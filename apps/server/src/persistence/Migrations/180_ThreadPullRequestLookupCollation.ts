import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Match the PR Hub lookup so each queue row can still seek by the entire PR key.
  yield* sql`DROP INDEX IF EXISTS projection_thread_pull_requests_pull_request_idx`;
  yield* sql`CREATE INDEX projection_thread_pull_requests_pull_request_idx
    ON projection_thread_pull_requests(provider, host, repository COLLATE NOCASE, number)`;
});
