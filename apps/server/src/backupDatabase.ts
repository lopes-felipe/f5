import {
  openRuntimeSqliteDatabase,
  type RuntimeSqliteDatabase,
} from "./persistence/runtimeSqlite.ts";
import { LATEST_MIGRATION_ID } from "./persistence/Migrations.ts";
import { EFFECT_SQL_MIGRATIONS_TABLE_SQL } from "./persistence/BaselineSchema.ts";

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

export async function inspectBackupDatabase(
  path: string,
  verifySchema?: (database: RuntimeSqliteDatabase, version: number) => Promise<void>,
): Promise<void> {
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
    await verifySchema?.(database, version);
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
