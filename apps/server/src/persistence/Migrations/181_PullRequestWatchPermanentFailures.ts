import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Earlier versions counted transient failures here as well.
  yield* sql`UPDATE thread_pull_request_watches SET read_failures = 0 WHERE read_failures > 0`;
});
