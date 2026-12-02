import type { ProviderItemId, TurnId } from "@t3tools/contracts";

import type { WorkLogEntry } from "./types";

export function providerCallKey(turnId: TurnId | null | undefined, itemId: string): string {
  return JSON.stringify([turnId ?? null, itemId]);
}

export function diagnosticCallKeyResolver(
  calls: ReadonlyArray<{
    turnId?: TurnId | null;
    providerItemId?: ProviderItemId | null;
  }>,
): (entry: WorkLogEntry) => string | undefined {
  const keysByItemId = new Map<ProviderItemId, Set<string>>();
  for (const call of calls) {
    if (!call.providerItemId) continue;
    const keys = keysByItemId.get(call.providerItemId) ?? new Set<string>();
    keys.add(providerCallKey(call.turnId, call.providerItemId));
    keysByItemId.set(call.providerItemId, keys);
  }
  return (entry) => {
    if (!entry.parentProviderItemId) return undefined;
    const keys = keysByItemId.get(entry.parentProviderItemId);
    if (entry.turnId) {
      const key = providerCallKey(entry.turnId, entry.parentProviderItemId);
      return keys?.has(key) ? key : undefined;
    }
    // Legacy diagnostics without a turn may attach only to an unambiguous call.
    return keys?.size === 1 ? keys.values().next().value : undefined;
  };
}
