import {
  inTransaction,
  type SqliteDatabase,
  type SqliteSchemaOwner,
} from "../ports/storage/index.js";
import type { Clock } from "../ports/clock/index.js";
import type { IdGenerator, TokenSecrets } from "../ports/ids/index.js";

// why: a handover binds to its lease's id and grant time, because a requester-chosen id can be granted again later and must not revive it.
const LEASE_HANDOVERS_V1 = `
CREATE TABLE lease_handovers (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL UNIQUE,
  lease_id TEXT NOT NULL,
  lease_granted_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
`;

export const handoversOwner: SqliteSchemaOwner = {
  migrations: [LEASE_HANDOVERS_V1],
  name: "lease_handovers",
  version: 1,
};

export interface HandoverRecord {
  readonly id: string;
  readonly hash: string;
  readonly leaseId: string;
  readonly leaseGrantedAt: number;
  readonly ownerId: string;
  readonly createdAt: number;
}

export interface HandoverOperations {
  create(lease: {
    readonly leaseId: string;
    readonly grantedAt: number;
    readonly ownerId: string;
  }): Promise<{ record: HandoverRecord; secret: string }>;
  verify(secret: string): Promise<HandoverRecord | undefined>;
  list(): Promise<HandoverRecord[]>;
  remove(id: string): Promise<void>;
  removeForOwner(ownerId: string): Promise<void>;
}

export interface HandoverStoreOptions {
  readonly database: SqliteDatabase;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
  readonly secrets: TokenSecrets;
}

export class HandoverStore implements HandoverOperations {
  readonly #database: SqliteDatabase;
  readonly #clock: Clock;
  readonly #idGenerator: IdGenerator;
  readonly #secrets: TokenSecrets;

  constructor(options: HandoverStoreOptions) {
    this.#database = options.database;
    this.#clock = options.clock;
    this.#idGenerator = options.idGenerator;
    this.#secrets = options.secrets;
  }

  async create(lease: {
    readonly leaseId: string;
    readonly grantedAt: number;
    readonly ownerId: string;
  }): Promise<{ record: HandoverRecord; secret: string }> {
    const secret = this.#secrets.generateSecret();
    const record: HandoverRecord = {
      id: `hov_${this.#idGenerator.generate()}`,
      hash: this.#secrets.hash(secret),
      leaseId: lease.leaseId,
      leaseGrantedAt: lease.grantedAt,
      ownerId: lease.ownerId,
      createdAt: this.#clock.now(),
    };
    inTransaction(this.#database, () => {
      this.#database
        .prepare(
          "INSERT INTO lease_handovers (id, hash, lease_id, lease_granted_at, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          record.id,
          record.hash,
          record.leaseId,
          record.leaseGrantedAt,
          record.ownerId,
          record.createdAt,
        );
    });
    return { record, secret };
  }

  async list(): Promise<HandoverRecord[]> {
    return this.#database
      .prepare("SELECT * FROM lease_handovers ORDER BY rowid")
      .all()
      .map(toRecord);
  }

  async remove(id: string): Promise<void> {
    inTransaction(this.#database, () => {
      this.#database.prepare("DELETE FROM lease_handovers WHERE id = ?").run(id);
    });
  }

  async removeForOwner(ownerId: string): Promise<void> {
    inTransaction(this.#database, () => {
      this.#database.prepare("DELETE FROM lease_handovers WHERE owner_id = ?").run(ownerId);
    });
  }

  async verify(secret: string): Promise<HandoverRecord | undefined> {
    const row = this.#database
      .prepare("SELECT * FROM lease_handovers WHERE hash = ?")
      .get(this.#secrets.hash(secret));
    return row === undefined ? undefined : toRecord(row);
  }
}

function toRecord(row: Record<string, unknown>): HandoverRecord {
  return {
    id: row.id as string,
    hash: row.hash as string,
    leaseId: row.lease_id as string,
    leaseGrantedAt: Number(row.lease_granted_at),
    ownerId: row.owner_id as string,
    createdAt: Number(row.created_at),
  };
}
