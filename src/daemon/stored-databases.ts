import { join } from "node:path";

import { z } from "zod";

import { HISTORY_DB_NAME, storedHistoryVersions } from "../history/index.js";
import type { Filesystem } from "../ports/filesystem/index.js";
import type { Logger } from "../ports/logging/index.js";
import type { SqliteDatabase, SqliteOpener } from "../ports/storage/index.js";
import { errorMessage } from "../shared/error-message/index.js";
import { STATE_DB_NAME, storedStateVersions } from "../state/index.js";

/** why: ADR 0147 §8: one database file as it is on the disk now, with the version of each part it holds. */
export interface StoredDatabase {
  readonly file: string;
  /** why: an update of a gateway and the worker of its install starts both on the new release, so the refusal says whose file it is. */
  readonly ofWorker: boolean;
  readonly parts: ReadonlyMap<string, number>;
}

/** why: `withWorker` is set for an update that also restarts the worker of the gateway's install. */
export type StoredDatabases = (withWorker: boolean) => Promise<readonly StoredDatabase[]>;

const FILES: Readonly<Record<string, (database: SqliteDatabase) => ReadonlyMap<string, number>>> = {
  [STATE_DB_NAME]: storedStateVersions,
  [HISTORY_DB_NAME]: storedHistoryVersions,
};

// why: a write-ahead log lets a reader in beside the writer, so only a file somebody holds exclusively is waited for, and the wait stops the whole process.
const BUSY_TIMEOUT_MS = 1_000;

export function storedDatabasesOf(options: {
  readonly dataDirectory: string;
  readonly workerDirectory: string;
  readonly filesystem: Filesystem;
  readonly sqlite: SqliteOpener;
  readonly logger: Logger;
}): StoredDatabases {
  const { dataDirectory, filesystem, logger, sqlite, workerDirectory } = options;
  const read = async (directory: string, file: string, ofWorker: boolean) => {
    const path = join(directory, file);
    if (!(await filesystem.exists(path))) return [];
    let database: SqliteDatabase | undefined;
    try {
      database = await sqlite.open(path, { readOnly: true });
      database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
      const parts = FILES[file]?.(database) ?? new Map<string, number>();
      return [{ file, ofWorker, parts }];
    } catch (error: unknown) {
      // why: a file nobody can read is no proof that the release cannot, and the rollback is still there.
      logger.warn("A database was not compared with the release to install", {
        error: errorMessage(error),
        path,
      });
      return [];
    } finally {
      database?.close();
    }
  };
  return async (withWorker) => {
    const found = [];
    for (const file of Object.keys(FILES)) {
      found.push(...(await read(dataDirectory, file, false)));
      if (withWorker) found.push(...(await read(workerDirectory, file, true)));
    }
    return found;
  };
}

const listSchema = z.record(z.string(), z.record(z.string(), z.number().int().min(0)));

/** why: `list` is `simlock.databases` as npm gave it. A release that has none, or one that cannot be read, or that does not name a part, says nothing about it, so only a part it names at a lower version refuses. */
export function databaseRefusal(
  release: string,
  list: unknown,
  stored: readonly StoredDatabase[],
): string | undefined {
  const parsed = listSchema.safeParse(list);
  if (!parsed.success) return undefined;
  for (const { file, ofWorker, parts } of stored) {
    const known = new Map(Object.entries(parsed.data[file] ?? {}));
    for (const [part, version] of parts) {
      const reads = known.get(part);
      if (reads === undefined || version <= reads) continue;
      const whose = ofWorker
        ? `the ${file} of the worker that shares this install`
        : `this daemon's ${file}`;
      return `simlock ${release} cannot read ${whose} (${part} is at version ${version}, it reads up to ${reads}). Nothing changed.`;
    }
  }
  return undefined;
}
