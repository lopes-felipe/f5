import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { uploadRemoteArchive } from "./remoteUpload";

it("retries only the lost chunk and finishes with the original archive pin", async () => {
  const root = await mkdtemp(join(tmpdir(), "f5-upload-"));
  try {
    const file = join(root, "runtime.tar.gz");
    const contents = Buffer.alloc(16 * 1024 * 1024 + 3, 10);
    const sha256 = createHash("sha256").update(contents).digest("hex");
    const pin = { file, sha256, version: "1.0.0", size: contents.length };
    await writeFile(file, contents);
    const chunk = vi.fn<Parameters<typeof uploadRemoteArchive>[1]["chunk"]>();
    const finish = vi.fn(async () => {});
    const progress = vi.fn();
    const backoff = async () => {};
    chunk
      .mockResolvedValueOnce("accepted")
      .mockResolvedValueOnce("transport-lost")
      .mockResolvedValueOnce("accepted");
    await uploadRemoteArchive(pin, { chunk, finish }, { progress, backoff });
    expect(chunk.mock.calls.map(([args, bytes]) => [args[4], bytes.length])).toEqual([
      ["0", 16 * 1024 * 1024],
      ["1", 3],
      ["1", 3],
    ]);
    expect(finish).toHaveBeenCalledExactlyOnceWith([
      "finish",
      "1.0.0",
      sha256,
      String(contents.length),
    ]);
    expect(progress.mock.calls).toEqual([
      [16 * 1024 * 1024, contents.length],
      [contents.length, contents.length],
    ]);
    chunk.mockReset().mockResolvedValue("transport-lost");
    finish.mockClear();
    await expect(uploadRemoteArchive(pin, { chunk, finish }, { backoff })).rejects.toThrow(
      "three attempts",
    );
    expect(chunk).toHaveBeenCalledTimes(3);
    expect(finish).not.toHaveBeenCalled();
    chunk.mockClear();
    await expect(
      uploadRemoteArchive({ ...pin, sha256: "0".repeat(64) }, { chunk, finish }),
    ).rejects.toThrow("digest differs");
    expect(chunk).not.toHaveBeenCalled();
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
