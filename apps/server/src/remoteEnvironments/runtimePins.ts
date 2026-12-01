import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseRelease, selectArtifact, sha256File, versionToken } from "@t3tools/shared/cliRelease";
import { version } from "../../package.json" with { type: "json" };
import { fetchRelease } from "../distribution/installation";

type Target = "linux-arm64" | "linux-x64";

async function fetchRuntime(address: string, signal: AbortSignal) {
  let url = new URL(address);
  for (let redirect = 0; redirect <= 5; redirect++) {
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Runtime downloads require HTTPS.");
    const reply = await fetch(url, { signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(reply.status)) return reply;
    await reply.body?.cancel();
    const location = reply.headers.get("location");
    if (!location) break;
    url = new URL(location, url);
  }
  throw new Error("Runtime download redirect limit reached.");
}

export async function resolveRuntimePin(target: Target) {
  const packed = process.env.F5_REMOTE_RUNTIME_PINS;
  const release = packed
    ? parseRelease(JSON.parse(packed))
    : await fetchRelease(
        "https://github.com/lopes-felipe/f5/releases/download/v" +
          versionToken(version) +
          "/f5-cli-release.json",
      );
  if (release.version !== version)
    throw new Error("Remote runtime pins do not match this F5 build.");
  return { ...selectArtifact(release, target), version: release.version };
}

export async function cacheRuntime(
  root: string,
  pin: Awaited<ReturnType<typeof resolveRuntimePin>>,
  signal: AbortSignal,
) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, pin.sha256 + ".tar.gz");
  const cached = await fs.stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (cached?.isFile() && cached.size === pin.size && (await sha256File(file)) === pin.sha256)
    return file;
  const staging = file + "." + randomUUID();
  const request = await fetchRuntime(
    pin.url,
    AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
  );
  if (!request.ok || !request.body) throw new Error("Could not download the pinned runtime.");
  const handle = await fs.open(staging, "wx", 0o600);
  try {
    const hash = createHash("sha256");
    let size = 0;
    for await (const chunk of request.body) {
      size += chunk.length;
      if (size > pin.size) throw new Error("The runtime download exceeded its pinned size.");
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    if (size !== pin.size || hash.digest("hex") !== pin.sha256)
      throw new Error("The runtime download does not match its pin.");
    await handle.sync();
    await handle.close();
    await fs.rename(staging, file);
    return file;
  } finally {
    await handle.close().catch(() => undefined);
    await fs.rm(staging, { force: true });
  }
}

export async function leaseRuntimeArchive(file: string, directory: string) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const lease = path.join(directory, "runtime.tar.gz");
  const staging = lease + "." + randomUUID();
  try {
    await fs.link(file, staging);
    await fs.rename(staging, lease);
    return lease;
  } finally {
    await fs.rm(staging, { force: true });
  }
}
