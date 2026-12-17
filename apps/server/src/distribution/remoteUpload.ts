import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { REMOTE_CHUNK_BYTES } from "./remoteBootstrap";

const MAX_ATTEMPTS = 3;

/** Transport failures can retry a chunk. A remote refusal can never retry. */
type ChunkOutcome = "accepted" | "transport-lost";

export interface RemoteBlob {
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  /** Bootstrap arguments that assemble, verify and install the uploaded chunks. */
  readonly finish: readonly string[];
}

/**
 * Upload verified files in chunks, then run each blob's finish command. Chunks the host already
 * verified for the same digest are skipped, so an interrupted upload resumes where it stopped.
 * Returns the bytes actually sent.
 */
export async function uploadRemoteBlobs(
  blobs: readonly RemoteBlob[],
  transport: {
    chunk(args: readonly string[], input: Buffer): Promise<ChunkOutcome>;
    finish(args: readonly string[]): Promise<void>;
    /** Chunk indexes the host already holds for a digest. */
    present?(sha256: string, size: number): Promise<ReadonlySet<number>>;
  },
  options: {
    readonly signal?: AbortSignal;
    readonly progress?: (received: number, total: number) => void;
    readonly backoff?: (attempt: number) => Promise<void>;
  } = {},
): Promise<number> {
  const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
  let received = 0;
  let sent = 0;
  for (const { file, size, sha256, finish } of blobs) {
    if (
      !isAbsolute(file) ||
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > 1024 ** 3 ||
      !/^[0-9a-f]{64}$/u.test(sha256)
    )
      throw new Error("Invalid pinned runtime archive.");
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== size)
        throw new Error("Pinned runtime archive size differs.");
      const hash = createHash("sha256");
      for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
        options.signal?.throwIfAborted();
        hash.update(chunk);
      }
      if (hash.digest("hex") !== sha256) throw new Error("Pinned runtime archive digest differs.");
      const present = (await transport.present?.(sha256, size)) ?? new Set<number>();
      for (let offset = 0, index = 0; offset < size; index++) {
        const length = Math.min(REMOTE_CHUNK_BYTES, size - offset);
        if (!present.has(index)) {
          const bytes = Buffer.allocUnsafe(length);
          for (let read = 0; read < length; ) {
            const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
            if (bytesRead === 0)
              throw new Error("Pinned runtime archive was truncated during upload.");
            read += bytesRead;
          }
          const digest = createHash("sha256").update(bytes).digest("hex");
          for (let attempt = 1; ; attempt++) {
            options.signal?.throwIfAborted();
            const args = ["chunk", sha256, String(size), String(index), digest];
            if ((await transport.chunk(args, bytes)) === "accepted") break;
            if (attempt === MAX_ATTEMPTS)
              throw new Error(
                "Runtime upload interrupted after three attempts on chunk " + (index + 1) + ".",
              );
            await (options.backoff?.(attempt) ??
              delay(attempt * 1000, undefined, { signal: options.signal }));
          }
          sent += length;
        }
        offset += length;
        received += length;
        options.progress?.(received, total);
      }
      options.signal?.throwIfAborted();
      await transport.finish(finish);
    } finally {
      await handle.close();
    }
  }
  return sent;
}

/** Parse the `chunks` bootstrap output: space-separated indexes. */
export function parsePresentChunks(output: string, size: number): ReadonlySet<number> {
  const count = Math.ceil(size / REMOTE_CHUNK_BYTES);
  const present = new Set<number>();
  for (const token of output.trim().split(/\s+/u)) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(token)) continue;
    const index = Number(token);
    if (index < count) present.add(index);
  }
  return present;
}
