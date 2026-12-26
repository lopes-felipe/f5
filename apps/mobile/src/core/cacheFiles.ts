import {
  deleteAsync,
  documentDirectory,
  getInfoAsync,
  makeDirectoryAsync,
  readAsStringAsync,
  writeAsStringAsync,
} from "expo-file-system/legacy";

/**
 * Per-host cached copies of what the phone last saw. The native side excludes `f5-cache` from
 * backups and protects it with iOS Data Protection (complete unless open).
 */
const root = () => (documentDirectory ?? "") + "f5-cache/";
const folder = (serverId: string) => root() + encodeURIComponent(serverId) + "/";

export async function readCacheFile(serverId: string, name: string): Promise<unknown> {
  const path = folder(serverId) + name;
  try {
    if (!(await getInfoAsync(path)).exists) return null;
    return JSON.parse(await readAsStringAsync(path));
  } catch {
    return null;
  }
}

export async function writeCacheFile(serverId: string, name: string, value: unknown) {
  const directory = folder(serverId);
  if (!(await getInfoAsync(directory)).exists)
    await makeDirectoryAsync(directory, { intermediates: true });
  await writeAsStringAsync(directory + name, JSON.stringify(value));
}

/** Removes every cached host, or one host's cache. */
export async function wipeCache(serverId?: string) {
  await deleteAsync(serverId ? folder(serverId) : root(), { idempotent: true });
}
