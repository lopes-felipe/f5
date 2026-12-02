import { Effect, References } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { inspectBackupDatabase } from "./backupDatabase.ts";
import { makeRuntimeSqliteLayer } from "./persistence/Layers/Sqlite.ts";
import { runMigrations, runMigrationsThrough } from "./persistence/Migrations.ts";

const schemaQuery = `
  SELECT type, name, tbl_name, sql FROM sqlite_schema
  WHERE NOT (type = 'table' AND name IN ('sqlite_stat1', 'sqlite_stat4')
    AND sql IN ('CREATE TABLE sqlite_stat1(tbl,idx,stat)', 'CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)'))
  ORDER BY type, name
`;
const migrationQuery = `
  SELECT migration_id, CASE
    WHEN migration_id = 178 AND name = 'PendingApprovalActivityLookup' THEN 'MobileDevices'
    ELSE name END AS name
  FROM effect_sql_migrations ORDER BY migration_id
`;

function referenceDatabase(version: number) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrationsThrough(version);
      const sql = yield* SqlClient.SqlClient;
      return {
        schema: yield* sql.unsafe(schemaQuery),
        migrations: yield* sql.unsafe(migrationQuery),
      };
    }).pipe(
      Effect.provide(makeRuntimeSqliteLayer({ filename: ":memory:" })),
      Effect.provideService(References.MinimumLogLevel, "None"),
    ),
  );
}

function canonicalRows(rows: ReadonlyArray<unknown>): string {
  return JSON.stringify(
    rows.map((row) => Object.entries(row as Record<string, unknown>).toSorted()),
  );
}

export function validateBackupDatabase(path: string): Promise<void> {
  return inspectBackupDatabase(path, async (database, version) => {
    const reference = await referenceDatabase(version);
    if (
      canonicalRows(database.prepare(schemaQuery).all()) !== canonicalRows(reference.schema) ||
      canonicalRows(database.prepare(migrationQuery).all()) !== canonicalRows(reference.migrations)
    )
      throw new Error("Backup database schema does not match the recorded F5 migrations.");
  });
}

export async function migrateStagedBackupDatabase(path: string): Promise<void> {
  await validateBackupDatabase(path);
  await Effect.runPromise(
    runMigrations.pipe(Effect.provide(makeRuntimeSqliteLayer({ filename: path }))),
  );
  await validateBackupDatabase(path);
}
