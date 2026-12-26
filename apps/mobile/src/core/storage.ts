import * as SecureStore from "expo-secure-store";
import { MAX_HOSTS } from "./hosts";
import { parseTailnetOrigin, type PairedServer } from "./pairing";

const KEY = "f5.servers";
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
let writes = Promise.resolve();

function parseServer(server: unknown): PairedServer | null {
  const value = server as PairedServer | null;
  if (
    !value ||
    typeof value.deviceToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.deviceToken) ||
    typeof value.serverId !== "string" ||
    !Array.isArray(value.origins) ||
    value.origins.length === 0 ||
    value.origins.length > 2
  )
    return null;
  try {
    return { ...value, origins: value.origins.map(parseTailnetOrigin) };
  } catch {
    return null;
  }
}

/** Paired hosts, the active one first. Entries that no longer parse are skipped. */
export async function readPairedServers(): Promise<PairedServer[]> {
  const raw = await SecureStore.getItemAsync(KEY, options);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const servers: PairedServer[] = [];
    for (const entry of parsed) {
      const server = parseServer(entry);
      if (server && !servers.some(({ serverId }) => serverId === server.serverId))
        servers.push(server);
    }
    return servers.slice(0, MAX_HOSTS);
  } catch {
    return [];
  }
}

export function writePairedServers(servers: readonly PairedServer[]) {
  const write = writes.then(() =>
    servers.length
      ? SecureStore.setItemAsync(KEY, JSON.stringify(servers.slice(0, MAX_HOSTS)), options)
      : SecureStore.deleteItemAsync(KEY, options),
  );
  writes = write.catch(() => {});
  return write;
}
