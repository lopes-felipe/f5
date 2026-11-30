import { beforeEach, expect, it, vi } from "vitest";
import {
  clearReplyDrafts,
  readReplyDraft,
  readThreadVisits,
  recordThreadVisit,
  ReplyDraftChanged,
  writeReplyDraft,
} from "./replyStorage";

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock("expo", () => ({ uuid: { v5: (id: string) => id, namespace: { oid: "oid" } } }));
vi.mock("expo-file-system/legacy", () => ({
  documentDirectory: "file:///documents/",
  getInfoAsync: async (path: string) => ({ exists: disk.has(path) }),
  makeDirectoryAsync: async (path: string) => void disk.set(path, ""),
  readAsStringAsync: async (path: string) => disk.get(path),
  writeAsStringAsync: async (path: string, value: string) => void disk.set(path, value),
  deleteAsync: async (path: string) => {
    for (const item of disk.keys())
      if (item === path || item.startsWith(path + (path.endsWith("/") ? "" : "/")))
        disk.delete(item);
  },
}));

const root = "file:///documents/f5-replies/";
const path = root + "device/thread.json";
const empty = { text: "" };

it("can write a new draft after removing the only image", async () => {
  const image = { uploadId: "12345678-abcd-abcd-abcd-123456789abc", sizeBytes: 42 };
  const attached = { text: "", images: [image] };
  const removed = { text: "", images: [] };
  await writeReplyDraft("device", "thread", attached, empty);
  await writeReplyDraft("device", "thread", removed, attached);
  await writeReplyDraft("device", "thread", attached, removed);
  expect(await readReplyDraft("device", "thread")).toEqual(attached);
});

it("replaces corrupt visit storage and preserves the baseline", async () => {
  disk.set(root + "device/visits.json", "{");
  expect(await readThreadVisits("device")).toEqual({});
  await recordThreadVisit("device", "", "baseline");
  await recordThreadVisit("device", "thread", "completion");
  expect(await readThreadVisits("device")).toEqual({ "": "baseline", thread: "completion" });
});

beforeEach(() => {
  disk.clear();
  disk.set(root + ".backup-excluded", "");
});

it("blocks stale writers even when both copies contain only unsent text", async () => {
  const first = { text: "first" };
  await writeReplyDraft("device", "thread", first, empty);
  const stale = await readReplyDraft("device", "thread");
  await writeReplyDraft("device", "thread", { text: "second" }, first);
  await expect(
    writeReplyDraft("device", "thread", { text: "old edit" }, stale),
  ).rejects.toBeInstanceOf(ReplyDraftChanged);
  expect(await readReplyDraft("device", "thread")).toEqual({ text: "second" });
  await writeReplyDraft("device", "thread", empty, { text: "second" });
  expect(disk.has(path)).toBe(false);
});

it("recovers editable text from an incompatible receipt and replaces unreadable JSON", async () => {
  disk.set(path, JSON.stringify({ text: "keep my text", pending: { obsolete: true } }));
  expect(await readReplyDraft("device", "thread")).toEqual({ text: "keep my text" });
  disk.set(path, "broken JSON");
  expect(await readReplyDraft("device", "thread")).toEqual(empty);
  await writeReplyDraft("device", "thread", { text: "new" }, empty);
  expect(await readReplyDraft("device", "thread")).toEqual({ text: "new" });
});

it("clears a revoked pairing and refuses later writes", async () => {
  await writeReplyDraft("revoked", "thread", { text: "old" }, empty);
  await clearReplyDrafts("revoked");
  expect(await readReplyDraft("revoked", "thread")).toEqual(empty);
  await expect(writeReplyDraft("revoked", "thread", { text: "late" }, empty)).rejects.toThrow(
    "Pairing ended",
  );
  expect(disk.has(root + "revoked/thread.json")).toBe(false);
});

it("fails closed when the native backup exclusion could not be installed", async () => {
  disk.delete(root + ".backup-excluded");
  await expect(writeReplyDraft("device", "thread", { text: "private" }, empty)).rejects.toThrow(
    "Draft backup exclusion unavailable",
  );
  expect(disk.has(path)).toBe(false);
});
