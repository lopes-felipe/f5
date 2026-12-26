import type { ThreadId } from "@t3tools/contracts";
import { identityKey, type ProcessRow } from "@t3tools/shared/processResources";

export interface ProcessOwner {
  readonly kind: "agent" | "terminal";
  readonly threadId: ThreadId | null;
  readonly label: string;
}

interface Registration {
  readonly owner: ProcessOwner;
  readonly spawnedAt: number;
  identity?: string;
}

export function makeProcessOwners() {
  const entries = new Map<number, Registration>();
  return {
    register(pid: number, owner: ProcessOwner, spawnedAt = Date.now()): () => void {
      const entry = { owner, spawnedAt };
      entries.set(pid, entry);
      return () => {
        if (entries.get(pid) === entry) entries.delete(pid);
      };
    },
    resolve(row: ProcessRow, sampledAt = Infinity): ProcessOwner | undefined {
      const entry = entries.get(row.pid);
      if (!entry || sampledAt < entry.spawnedAt || row.startedAt < entry.spawnedAt - 2_000) return;
      const key = identityKey(row);
      entry.identity ??= key;
      if (entry.identity === key) return entry.owner;
    },
    counts() {
      let liveAgentProcesses = 0;
      let runningTerminals = 0;
      for (const { owner } of entries.values()) {
        if (owner.kind === "agent") liveAgentProcesses++;
        else runningTerminals++;
      }
      return { liveAgentProcesses, runningTerminals };
    },
  };
}

export const processOwners = makeProcessOwners();
export const registerProcessOwner = processOwners.register;
