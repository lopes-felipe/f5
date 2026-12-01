import { Effect, References } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { makeRuntimeSqliteLayer } from "./persistence/Layers/Sqlite.ts";
import {
  openRuntimeSqliteDatabase,
  type RuntimeSqliteDatabase,
} from "./persistence/runtimeSqlite.ts";
import {
  LATEST_MIGRATION_ID,
  runMigrations,
  runMigrationsThrough,
} from "./persistence/Migrations.ts";
import { EFFECT_SQL_MIGRATIONS_TABLE_SQL } from "./persistence/BaselineSchema.ts";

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

/** Remove only from a detached export or staged restore database. */
export function clearBackedUpMobileDevices(database: RuntimeSqliteDatabase): void {
  if (
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mobile_devices'")
      .get() &&
    database.prepare("SELECT 1 FROM mobile_devices LIMIT 1").get()
  ) {
    database.exec("PRAGMA secure_delete=ON; DELETE FROM mobile_devices");
  }
}

export async function validateBackupDatabase(path: string, verifySchema = true): Promise<void> {
  const database = await openRuntimeSqliteDatabase(path, { readOnly: true });
  try {
    database.exec("PRAGMA trusted_schema=OFF");
    const migrationTable = database
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get() as { sql?: string } | null | undefined;
    if (migrationTable?.sql !== EFFECT_SQL_MIGRATIONS_TABLE_SQL)
      throw new Error("Backup database migration metadata is missing or invalid.");
    const latest = database
      .prepare("SELECT max(migration_id) AS version FROM effect_sql_migrations")
      .get() as { version?: number | null } | null | undefined;
    const version = latest?.version;
    if (version == null || !Number.isSafeInteger(version) || version < 1)
      throw new Error("Backup database migration version is invalid.");
    if (version > LATEST_MIGRATION_ID) {
      throw new Error(
        `Backup schema version ${latest?.version} is newer than supported version ${LATEST_MIGRATION_ID}.`,
      );
    }
    if (verifySchema) {
      const reference = await referenceDatabase(version);
      if (
        canonicalRows(database.prepare(schemaQuery).all()) !== canonicalRows(reference.schema) ||
        canonicalRows(database.prepare(migrationQuery).all()) !==
          canonicalRows(reference.migrations)
      )
        throw new Error("Backup database schema does not match the recorded F5 migrations.");
    }
    const integrity = database.prepare("PRAGMA integrity_check").all() as Array<
      Record<string, unknown>
    >;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error("Backup database integrity check failed.");
    }
  } finally {
    database.close();
  }
}
export async function migrateStagedBackupDatabase(path: string): Promise<void> {
  await validateBackupDatabase(path);
  await Effect.runPromise(
    runMigrations.pipe(Effect.provide(makeRuntimeSqliteLayer({ filename: path }))),
  );
  await validateBackupDatabase(path);
}
