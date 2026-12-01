import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { versionToken } from "@t3tools/shared/cliRelease";

const CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_ATTEMPTS = 3;

/** Transport failures can retry a chunk. A remote refusal can never retry. */
type ChunkOutcome = "accepted" | "transport-lost";

export async function uploadRemoteArchive(
  pin: {
    readonly file: string;
    readonly version: string;
    readonly size: number;
    readonly sha256: string;
  },
  transport: {
    chunk(args: readonly string[], input: Buffer): Promise<ChunkOutcome>;
    finish(args: readonly string[]): Promise<void>;
  },
  options: {
    readonly signal?: AbortSignal;
    readonly progress?: (received: number, total: number) => void;
    readonly backoff?: (attempt: number) => Promise<void>;
  } = {},
): Promise<void> {
  const { file, version, size, sha256 } = pin;
  versionToken(version);
  if (
    !isAbsolute(file) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 1024 ** 3 ||
    !/^[0-9a-f]{64}$/u.test(sha256)
  )
    throw new Error("Invalid pinned runtime archive.");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== size)
      throw new Error("Pinned runtime archive size differs.");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      options.signal?.throwIfAborted();
      hash.update(chunk);
    }
    if (hash.digest("hex") !== sha256) throw new Error("Pinned runtime archive digest differs.");
    const metadata = [version, sha256, String(size)];
    for (let offset = 0, index = 0; offset < size; index++) {
      const length = Math.min(CHUNK_BYTES, size - offset);
      const bytes = Buffer.allocUnsafe(length);
      for (let read = 0; read < length; ) {
        const { bytesRead } = await handle.read(bytes, read, length - read, offset + read);
        if (bytesRead === 0) throw new Error("Pinned runtime archive was truncated during upload.");
        read += bytesRead;
      }
      const digest = createHash("sha256").update(bytes).digest("hex");
      for (let attempt = 1; ; attempt++) {
        options.signal?.throwIfAborted();
        if (
          (await transport.chunk(["chunk", ...metadata, String(index), digest], bytes)) ===
          "accepted"
        )
          break;
        if (attempt === MAX_ATTEMPTS)
          throw new Error(
            "Runtime upload interrupted after three attempts on chunk " + (index + 1) + ".",
          );
        await (options.backoff?.(attempt) ??
          delay(attempt * 1000, undefined, { signal: options.signal }));
      }
      offset += length;
      options.progress?.(offset, size);
    }
    options.signal?.throwIfAborted();
    await transport.finish(["finish", ...metadata]);
  } finally {
    await handle.close();
  }
}
