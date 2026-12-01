import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parsePresentChunks, uploadRemoteBlobs } from "./remoteUpload";

const CHUNK = 16 * 1024 * 1024;

async function withBlob(
  size: number,
  run: (blob: { file: string; sha256: string; size: number }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "f5-upload-"));
  try {
    const file = join(root, "runtime.tar.gz");
    const contents = Buffer.alloc(size, 10);
    await writeFile(file, contents);
    await run({ file, sha256: createHash("sha256").update(contents).digest("hex"), size });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

it("retries only the lost chunk and finishes with the blob's finish command", async () => {
  await withBlob(CHUNK + 3, async (blob) => {
    const finishArgs = ["finish", "1.0.0", blob.sha256, String(blob.size), "install"];
    const chunk = vi.fn<Parameters<typeof uploadRemoteBlobs>[1]["chunk"]>();
    const finish = vi.fn(async () => {});
    const progress = vi.fn();
    const backoff = async () => {};
    chunk
      .mockResolvedValueOnce("accepted")
      .mockResolvedValueOnce("transport-lost")
      .mockResolvedValueOnce("accepted");
    const sent = await uploadRemoteBlobs(
      [{ ...blob, finish: finishArgs }],
      { chunk, finish },
      { progress, backoff },
    );
    expect(sent).toBe(blob.size);
    expect(chunk.mock.calls.map(([args, bytes]) => [args, bytes.length])).toEqual([
      [["chunk", blob.sha256, String(blob.size), "0", expect.any(String)], CHUNK],
      [["chunk", blob.sha256, String(blob.size), "1", expect.any(String)], 3],
      [["chunk", blob.sha256, String(blob.size), "1", expect.any(String)], 3],
    ]);
    expect(finish).toHaveBeenCalledExactlyOnceWith(finishArgs);
    expect(progress.mock.calls).toEqual([
      [CHUNK, blob.size],
      [blob.size, blob.size],
    ]);
    chunk.mockReset().mockResolvedValue("transport-lost");
    finish.mockClear();
    await expect(
      uploadRemoteBlobs([{ ...blob, finish: finishArgs }], { chunk, finish }, { backoff }),
    ).rejects.toThrow("three attempts");
    expect(chunk).toHaveBeenCalledTimes(3);
    expect(finish).not.toHaveBeenCalled();
    chunk.mockClear();
    await expect(
      uploadRemoteBlobs([{ ...blob, sha256: "0".repeat(64), finish: finishArgs }], {
        chunk,
        finish,
      }),
    ).rejects.toThrow("digest differs");
    expect(chunk).not.toHaveBeenCalled();
  });
});

it("resumes after the chunks the host already verified", async () => {
  await withBlob(2 * CHUNK + 5, async (blob) => {
    const chunk = vi.fn<Parameters<typeof uploadRemoteBlobs>[1]["chunk"]>(async () => "accepted");
    const finish = vi.fn(async () => {});
    const present = vi.fn(async () => new Set([0, 1]));
    const progress = vi.fn();
    const sent = await uploadRemoteBlobs(
      [{ ...blob, finish: ["finish"] }],
      { chunk, finish, present },
      { progress },
    );
    expect(present).toHaveBeenCalledExactlyOnceWith(blob.sha256, blob.size);
    expect(chunk.mock.calls.map(([args]) => args[3])).toEqual(["2"]);
    expect(sent).toBe(5);
    // Skipped chunks still count toward progress, so the bar starts where the upload resumed.
    expect(progress.mock.calls.map(([received]) => received)).toEqual([
      CHUNK,
      2 * CHUNK,
      2 * CHUNK + 5,
    ]);
    expect(finish).toHaveBeenCalledOnce();
  });
});

it("parses chunk listings and ignores indexes outside the archive", () => {
  expect([...parsePresentChunks(" 0 2 7 x 01\n", 3 * CHUNK)]).toEqual([0, 2]);
  expect(parsePresentChunks("\n", CHUNK).size).toBe(0);
});
