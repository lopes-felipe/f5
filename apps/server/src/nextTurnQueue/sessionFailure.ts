import type { ProjectionThreadSession } from "../persistence/Services/ProjectionThreadSessions.ts";

type SessionFailureFields = Pick<
  ProjectionThreadSession,
  "status" | "lastError" | "lastErrorId" | "lastErrorOccurredAt"
>;

/** Stable across session metadata updates and for legacy sessions without an event ID. */
export function queueSessionFailureKey(session: SessionFailureFields | null): string | null {
  if (session?.status !== "error") return null;
  if (session.lastErrorId) return "event:" + session.lastErrorId;
  if (session.lastErrorOccurredAt) return "at:" + session.lastErrorOccurredAt;
  return "legacy:" + (session.lastError ?? "");
}
