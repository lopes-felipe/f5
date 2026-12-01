import type { OrchestrationGetTurnDiffInput } from "@t3tools/contracts";
import { Effect, Option } from "effect";
import type { CheckpointDiffQueryShape } from "../checkpointing/Services/CheckpointDiffQuery.ts";
import { createPatchCollector } from "../git/patchTruncation.ts";
import { MobileRouteError } from "./listener.ts";

export async function readMobileCheckpointReview(
  query: CheckpointDiffQueryShape["getTurnDiff"],
  input: OrchestrationGetTurnDiffInput,
  authorized: () => boolean,
) {
  if (!authorized()) throw new MobileRouteError("forbidden");
  // Leave room for worst-case JSON escaping below the socket response cap.
  const collector = createPatchCollector(140 * 1024);
  const finished = await Effect.runPromise(
    query(input, collector.write).pipe(Effect.timeoutOption("12 seconds")),
  ).catch(() => {
    throw new MobileRouteError("workspace-unavailable");
  });
  if (!authorized()) throw new MobileRouteError("forbidden");
  if (Option.isNone(finished)) throw new MobileRouteError("busy", 1000);
  const { patch, truncated, completeSections } = collector.finish();
  return { patch: truncated && !completeSections ? "" : patch, truncated };
}
