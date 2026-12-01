import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CaptureCpuProfileInput, CpuProfileArtifact } from "@t3tools/contracts";
import { readVolumeStat } from "../storage/diskSpace.ts";

const profileDirectory = (logsDir: string) => path.join(logsDir, "observability", "profiles");
const PROFILE_NAME = /^cpu-\d{13}-[a-f0-9-]+\.cpuprofile$/;
const MAX_FILE_BYTES = 64 * 1024 ** 2;
const MAX_FILES = 10;
let running = false;

async function readProfiles(directory: string): Promise<CpuProfileArtifact[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const files: CpuProfileArtifact[] = [];
  for (const entry of entries
    .filter((entry) => entry.isFile() && PROFILE_NAME.test(entry.name))
    .sort((left, right) => right.name.localeCompare(left.name))) {
    const filename = path.join(directory, entry.name);
    const info = await lstat(filename).catch(() => null);
    if (info?.isFile())
      files.push({
        path: filename,
        bytes: info.size,
        createdAt: new Date(Number(entry.name.slice(4, 17))).toISOString(),
      });
  }
  return files;
}

export const listProfileArtifacts = async (logsDir: string) =>
  (await readProfiles(profileDirectory(logsDir))).slice(0, MAX_FILES);

export async function captureCpuProfile(
  logsDir: string,
  durationSeconds: CaptureCpuProfileInput["durationSeconds"],
  signal: AbortSignal,
): Promise<CpuProfileArtifact> {
  if (process.versions.bun) throw new Error("CPU profiling requires a Node backend.");
  if (running) throw new Error("Another CPU profile is already recording.");
  running = true;
  let partial: string | undefined;
  try {
    signal.throwIfAborted();
    const directory = profileDirectory(logsDir);
    const available = await readVolumeStat(directory);
    if (available.freeBytes < 1024 ** 3)
      throw new Error("CPU profiling requires at least 1 GiB free on the logs volume.");
    const { Session } = await import("node:inspector/promises");
    signal.throwIfAborted();
    const inspector = new Session();
    inspector.connect();
    let contents: string;
    try {
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.start");
      await delay(durationSeconds * 1000, undefined, { signal });
      const { profile } = await inspector.post("Profiler.stop");
      signal.throwIfAborted();
      contents = JSON.stringify(profile);
    } finally {
      inspector.disconnect();
    }
    const bytes = Buffer.byteLength(contents);
    if (bytes > MAX_FILE_BYTES) throw new Error("The CPU profile exceeded 64 MiB.");
    const now = Date.now();
    const filename = path.join(directory, "cpu-" + now + "-" + randomUUID() + ".cpuprofile");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    partial = filename;
    await writeFile(filename, contents, { mode: 0o600, flag: "wx", signal });
    signal.throwIfAborted();
    const profiles = await readProfiles(directory);
    await Promise.all(
      profiles.slice(MAX_FILES).map((artifact) => rm(artifact.path, { force: true })),
    );
    signal.throwIfAborted();
    partial = undefined;
    return { path: filename, bytes, createdAt: new Date(now).toISOString() };
  } finally {
    running = false;
    if (partial) await rm(partial, { force: true }).catch(() => undefined);
  }
}
