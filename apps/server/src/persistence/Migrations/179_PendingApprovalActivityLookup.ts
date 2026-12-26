import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import mobileDevices from "./178_MobileDevices.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Early builds of this port used 178 before Phone access claimed that number.
  const [previous] = yield* sql<{
    name: string;
  }>`SELECT name FROM effect_sql_migrations WHERE migration_id = 178`;
  if (previous?.name === "PendingApprovalActivityLookup") yield* mobileDevices;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_projection_thread_activities_approval_request
    ON projection_thread_activities(thread_id, json_extract(payload_json, '$.requestId'))
    WHERE kind = 'approval.requested' AND json_valid(payload_json)`;
});
