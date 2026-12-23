import {
  inTransaction,
  type SqliteDatabase,
  type SqliteSchemaOwner,
} from "../ports/storage/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { IdGenerator, TokenSecrets } from "../ports/ids/index.js";
import type { TokenRecord, TokenRole } from "./tokens.js";

const TOKENS_V1 = `
CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('agent', 'operator', 'worker')),
  label TEXT,
  created_at INTEGER NOT NULL
) STRICT;
`;

// why: the unique index keeps a worker id pinned to one live token, so a second token cannot take over a paired worker.
const TOKENS_V2 = `
ALTER TABLE tokens ADD COLUMN worker_id TEXT;
CREATE UNIQUE INDEX tokens_worker_id ON tokens (worker_id);
`;

const TOKENS_V3 = `
ALTER TABLE tokens ADD COLUMN expires_at INTEGER;
`;

// why: SQLite enforces CHECK constraints on the table definition, so adding `viewer` rebuilds the
// table in rowid order (preserving `list()`'s order) and restores the pinned-worker unique index.
const TOKENS_V4 = `
CREATE TABLE tokens_v4 (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('agent', 'viewer', 'operator', 'worker')),
  label TEXT,
  created_at INTEGER NOT NULL,
  worker_id TEXT,
  expires_at INTEGER
) STRICT;
INSERT INTO tokens_v4 (id, hash, role, label, created_at, worker_id, expires_at)
  SELECT id, hash, role, label, created_at, worker_id, expires_at FROM tokens ORDER BY rowid;
DROP TABLE tokens;
ALTER TABLE tokens_v4 RENAME TO tokens;
CREATE UNIQUE INDEX tokens_worker_id ON tokens (worker_id);
`;

export const tokensOwner: SqliteSchemaOwner = {
  migrations: [TOKENS_V1, TOKENS_V2, TOKENS_V3, TOKENS_V4],
  name: "tokens",
  version: 4,
};

export interface TokenStoreOptions {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
  readonly secrets: TokenSecrets;
}

export class TokenStore {
  readonly #database: SqliteDatabase;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #secrets: TokenSecrets;

  constructor(options: TokenStoreOptions) {
    this.#database = options.database;
    this.#clock = options.clock;
    this.#idGenerator = options.idGenerator;
    this.#secrets = options.secrets;
  }

  // why: each call is one synchronous transaction, so two at once never see each other half done.
  async create(
    role: TokenRole,
    label?: string,
    expiresInMs?: number,
  ): Promise<{ record: TokenRecord; secret: string }> {
    const secret = this.#secrets.generateSecret();
    const record: TokenRecord = {
      id: `tok_${this.#idGenerator.generate()}`,
      hash: this.#secrets.hash(secret),
      role,
      ...(label === undefined ? {} : { label }),
      createdAt: this.#clock.now(),
    };
    const expiresAt = expiresInMs === undefined ? undefined : record.createdAt + expiresInMs;
    inTransaction(this.#database, () => {
      this.#database
        .prepare(
          "INSERT INTO tokens (id, hash, role, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.id,
          record.hash,
          record.role,
          record.label ?? null,
          record.createdAt,
          expiresAt ?? null,
        );
    });
    return { record: expiresAt === undefined ? record : { ...record, expiresAt }, secret };
  }

  async list(): Promise<TokenRecord[]> {
    return this.#database.prepare("SELECT * FROM tokens ORDER BY rowid").all().map(toRecord);
  }

  // why: the answer is the row as it was removed, so what announces the revoke needs no second read; undefined when no token has the id.
  async revoke(id: string): Promise<TokenRecord | undefined> {
    const row = inTransaction(this.#database, () =>
      this.#database.prepare("DELETE FROM tokens WHERE id = ? RETURNING *").get(id),
    );
    return row === undefined ? undefined : toRecord(row);
  }

  // why: OR IGNORE leaves the row unpinned when another token holds the id, and the re-read in the same transaction decides, so two first joins at once cannot both win.
  async pinWorker(id: string, workerId: string): Promise<boolean> {
    return inTransaction(this.#database, () => {
      this.#database
        .prepare("UPDATE OR IGNORE tokens SET worker_id = ? WHERE id = ? AND worker_id IS NULL")
        .run(workerId, id);
      const row = this.#database.prepare("SELECT worker_id FROM tokens WHERE id = ?").get(id);
      return row?.worker_id === workerId;
    });
  }

  async byId(id: string): Promise<TokenRecord | undefined> {
    const row = this.#database.prepare("SELECT * FROM tokens WHERE id = ?").get(id);
    return row === undefined ? undefined : toRecord(row);
  }

  async verify(secret: string): Promise<TokenRecord | undefined> {
    const row = this.#database
      .prepare("SELECT * FROM tokens WHERE hash = ?")
      .get(this.#secrets.hash(secret));
    return row === undefined ? undefined : toRecord(row);
  }
}

function toRecord(row: Record<string, unknown>): TokenRecord {
  return {
    id: row.id as string,
    hash: row.hash as string,
    role: row.role as TokenRole,
    ...(row.label === null ? {} : { label: row.label as string }),
    createdAt: Number(row.created_at),
    ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
    ...(row.worker_id === null ? {} : { workerId: row.worker_id as string }),
  };
}
