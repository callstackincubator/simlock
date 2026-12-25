import type { SqliteDatabase } from "../ports/storage/index.js";
import { inTransaction } from "./database.js";
import type { HistoryProjectionDefinition } from "./index.js";
import { errorMessage, withStop } from "../shared/error-message/index.js";

const SET_VERSION_SQL = `INSERT INTO projection_versions (name, version) VALUES (?, ?)
  ON CONFLICT (name) DO UPDATE SET version = excluded.version`;

function storedVersion(database: SqliteDatabase, name: string): number {
  const row = database.prepare("SELECT version FROM projection_versions WHERE name = ?").get(name);
  return row === undefined ? 0 : Number(row.version);
}

/** why: the versions the file holds, a projection this simlock does not run included. */
export function storedHistoryVersions(database: SqliteDatabase): ReadonlyMap<string, number> {
  const rows = database.prepare("SELECT name, version FROM projection_versions").all();
  return new Map(rows.map((row) => [String(row.name), Number(row.version)]));
}

export function isMarkedRebuilding(database: SqliteDatabase, name: string): boolean {
  const row = database
    .prepare("SELECT rebuilding FROM projection_versions WHERE name = ?")
    .get(name);
  return row !== undefined && Number(row.rebuilding) !== 0;
}

export function migrateProjection(
  database: SqliteDatabase,
  projection: HistoryProjectionDefinition,
): void {
  const stored = storedVersion(database, projection.name);
  if (stored > projection.version) {
    throw new Error(
      `History projection ${projection.name} is at version ${stored}; this simlock knows up to ${projection.version}. Upgrade simlock, or move history.db away.`,
    );
  }
  for (let from = stored; from < projection.version; from += 1) {
    try {
      inTransaction(database, () => {
        database.exec(projection.migrations[from] ?? "");
        database.prepare(SET_VERSION_SQL).run(projection.name, from + 1);
      });
    } catch (error: unknown) {
      const reason = errorMessage(error);
      throw new Error(
        `History projection ${projection.name} could not move from version ${from} to ${from + 1}: ${withStop(reason)} Upgrade simlock, or move history.db away.`,
        { cause: error },
      );
    }
  }
}

export function markRebuilding(database: SqliteDatabase, name: string): void {
  database
    .prepare(
      `INSERT INTO projection_versions (name, version, rebuilding) VALUES (?, 0, 1)
       ON CONFLICT (name) DO UPDATE SET rebuilding = 1`,
    )
    .run(name);
}

export function markRebuilt(
  database: SqliteDatabase,
  projection: HistoryProjectionDefinition,
): void {
  database
    .prepare(
      `INSERT INTO projection_versions (name, version, rebuilding) VALUES (?, ?, 0)
       ON CONFLICT (name) DO UPDATE SET version = excluded.version, rebuilding = 0`,
    )
    .run(projection.name, projection.version);
}
