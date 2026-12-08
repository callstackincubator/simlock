import { MemoryFilesystem } from "../ports/filesystem/index.js";
import { NoopLogger } from "../ports/logging/index.js";
import {
  NodeSqliteOpener,
  type SqliteOpener,
  type SqliteSchemaOwner,
} from "../ports/storage/index.js";
import { openStateDatabase, type StateDatabase } from "./open.js";

/**
 * why: Test-only: a `state.db` in SQLite's memory for the owners a test names. Only a `*.test.ts`
 * file, a `test-*.ts` helper or another component's `testing.ts` may import this file.
 */

// why: the real adapter on SQLite's in-memory database, whatever path the state module asks for.
const memorySqlite: SqliteOpener = {
  open: (_path, options) => new NodeSqliteOpener().open(":memory:", options),
};

export function openMemoryState(owners: readonly SqliteSchemaOwner[]): Promise<StateDatabase> {
  return openStateDatabase({
    dataDirectory: "/memory",
    filesystem: new MemoryFilesystem(),
    logger: new NoopLogger(),
    oldFiles: [],
    owners,
    sqlite: memorySqlite,
    upgradeStep: "",
  });
}
