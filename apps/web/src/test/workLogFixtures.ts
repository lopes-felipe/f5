import {
  EventId,
  ProviderItemId,
  TurnId,
  type OrchestrationThreadActivity,
} from "@t3tools/contracts";

import type { WorkLogEntry } from "../workLog/types";

export const turn = (id: string): TurnId => TurnId.makeUnsafe(id);
export const item = (id: string): ProviderItemId => ProviderItemId.makeUnsafe(id);

export function makeActivity(overrides: {
  id?: string;
  createdAt?: string;
  kind?: string;
  summary?: string;
  tone?: OrchestrationThreadActivity["tone"];
  payload?: Record<string, unknown>;
  turnId?: string;
  sequence?: number;
}): OrchestrationThreadActivity {
  return {
    id: EventId.makeUnsafe(overrides.id ?? crypto.randomUUID()),
    createdAt: overrides.createdAt ?? "2026-02-23T00:00:00.000Z",
    kind: overrides.kind ?? "tool.completed",
    summary: overrides.summary ?? "Tool call",
    tone: overrides.tone ?? "tool",
    payload: overrides.payload ?? {},
    turnId: overrides.turnId ? turn(overrides.turnId) : null,
    ...(overrides.sequence !== undefined ? { sequence: overrides.sequence } : {}),
  };
}

export function makeEntry(overrides: Partial<WorkLogEntry> & { id: string }): WorkLogEntry {
  return {
    createdAt: "2026-02-23T00:00:00.000Z",
    label: overrides.id,
    tone: "tool",
    ...overrides,
  };
}
