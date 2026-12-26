import type { PairedServer } from "../src/core/pairing";
import type * as Storage from "../src/core/storage";

// The unsigned hosted simulator cannot use the iOS keychain. This fixture keeps
// its generated device credentials in memory for the duration of the smoke test.
let pairedServers: PairedServer[] = [];

export const readPairedServers: typeof Storage.readPairedServers = async () => [...pairedServers];

export const writePairedServers: typeof Storage.writePairedServers = async (servers) => {
  pairedServers = [...servers];
};

// Metro swaps this file in for src/core/storage.ts, so it must export everything that module does.
({ readPairedServers, writePairedServers }) satisfies typeof Storage;
