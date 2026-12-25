import type { SqliteDatabase } from "../ports/storage/index.js";
import { inTransaction } from "./database.js";

const STEP_PAGES = 200;

export interface PruneSettings {
  readonly now: number;
  readonly retention: number;
  readonly maxBytes: number;
  readonly projections: ReadonlyArray<{ prune(now: number, maxRows: number): boolean }>;
  /** why: read again before each step, because events are written between two of them. */
  readonly storedBytes: () => number;
  readonly onRemoved: (bytes: number) => void;
  readonly stepRows: number;
  readonly busyTimeoutMs: number;
}

export function totalEventBytes(database: SqliteDatabase): number {
  return Number(
    database.prepare("SELECT COALESCE(SUM(size), 0) AS total FROM events").get()?.total,
  );
}

/** why: each yield is a point with no open transaction, where the caller may let the event loop run or abandon the prune. */
export function* pruneHistory(
  database: SqliteDatabase,
  settings: PruneSettings,
): Generator<undefined, void, undefined> {
  const { maxBytes, now, projections, stepRows, storedBytes } = settings;
  const cutoff = now - settings.retention;
  while (removeOldest(database, settings, cutoff) === stepRows) yield;
  while (storedBytes() > maxBytes) {
    if (removeOldest(database, settings) === 0) break;
    yield;
  }
  for (const projection of projections) {
    while (inTransaction(database, () => projection.prune(now, stepRows))) yield;
  }
  while (vacuumStep(database)) yield;
  checkpoint(database, settings.busyTimeoutMs);
}

function removeOldest(database: SqliteDatabase, settings: PruneSettings, before?: number): number {
  const removed = inTransaction(database, () =>
    database
      .prepare(
        `DELETE FROM events WHERE rowid IN (
           SELECT rowid FROM events ${before === undefined ? "" : "WHERE timestamp < ?"}
           ORDER BY timestamp, seq, rowid LIMIT ?
         ) RETURNING size`,
      )
      .all(...(before === undefined ? [] : [before]), settings.stepRows),
  );
  settings.onRemoved(removed.reduce((sum, row) => sum + Number(row.size), 0));
  return removed.length;
}

function vacuumStep(database: SqliteDatabase): boolean {
  const before = freePages(database);
  if (before === 0) return false;
  database.exec(`PRAGMA incremental_vacuum(${STEP_PAGES})`);
  const after = freePages(database);
  // why: a file made without auto_vacuum=INCREMENTAL never gives a page back
  return after > 0 && after < before;
}

function checkpoint(database: SqliteDatabase, busyTimeoutMs: number): void {
  // why: truncating waits for another process's reader on the event loop, up to the busy timeout; without the wait a -wal in use is truncated by a later prune
  database.exec("PRAGMA busy_timeout=0");
  try {
    database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    database.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
  }
}

function freePages(database: SqliteDatabase): number {
  return Number(database.prepare("PRAGMA freelist_count").get()?.freelist_count);
}
