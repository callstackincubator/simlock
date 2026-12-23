import { crc32 } from "node:zlib";
import { NodeSqliteOpener, type SqliteDatabase } from "../../ports/storage/index.js";
import type { MemoryFilesystem } from "../../ports/filesystem/index.js";
import {
  iosSourceDataOwner,
  IosSourceTable,
  type SourceFile,
  type SourceRecord,
} from "./source-data.js";

export { appleList, publishAppleList } from "./test-published-runtimes.js";

export async function memorySourceDatabase(): Promise<SqliteDatabase> {
  const database = await new NodeSqliteOpener().open(":memory:", { readOnly: false });
  for (const migration of iosSourceDataOwner.migrations) database.exec(migration);
  return database;
}

export interface PlantedSource {
  readonly deviceTypeId: string;
  /** why: the files that name the lineage, as a source's make recorded them. */
  readonly files?: readonly SourceFile[];
  /** why: `null` is a source made before lineages were kept; absent is a lineage of no simulator. */
  readonly lineage?: readonly string[] | null;
  readonly savedWithoutLineage?: boolean;
  /** why: `false` is a source saved before sources kept their app database (null in the row); absent is one saved by code that keeps it. */
  readonly keepsDatabase?: boolean;
  /** why: a seed saved after a copy of it settled (ADR 0090); absent is a quick seed. */
  readonly settled?: boolean;
  /** why: what the seed's make saw of its first boot's language settings; absent is a row with no such state (null). */
  readonly languageSettings?: 0 | 1 | 2;
  /** why: the plain leases already copied from this seed (ADR 0090). */
  readonly leases?: number;
  /** why: the row of a settle, or of the quick seed it retired, names the other seed (ADR 0090). */
  readonly settleOf?: string;
  readonly createdAt?: number;
  readonly kind?: "seed" | "baseline";
  readonly maker?: string;
  readonly model?: string;
  readonly osVersion?: string;
  readonly runtimeBuild?: string;
  readonly runtimeId: string;
  readonly sizeBytes?: number;
  readonly state?: "making" | "ready";
  readonly setPath?: string;
  readonly throwawayUdid?: string;
  readonly udid?: string;
}

/** why: a source row as an earlier process, or an earlier call of this one, left it, so a test starts from the row and not from the make. */
export function plantSource(database: SqliteDatabase, source: PlantedSource): SqliteDatabase {
  const table = new IosSourceTable(database);
  const sourceId = `planted-${source.udid ?? source.maker ?? "making"}-${source.runtimeId}`;
  table.insertMaking({
    createdAt: source.createdAt ?? 0,
    deviceTypeId: source.deviceTypeId,
    kind: source.kind ?? "seed",
    maker: source.maker ?? "planted",
    model: source.model ?? "iPhone 16",
    osVersion: source.osVersion ?? "26.5",
    runtimeBuild: source.runtimeBuild,
    runtimeId: source.runtimeId,
    ...(source.settleOf === undefined ? {} : { settleOf: source.settleOf }),
    setPath: source.setPath ?? "/Devices/sources",
    sourceId,
    specKey: `${source.deviceTypeId}\u0000${source.runtimeId}`,
  });
  if (source.udid !== undefined) table.setUdid(sourceId, source.udid);
  if (source.throwawayUdid !== undefined) table.setThrowaway(sourceId, source.throwawayUdid);
  if (source.state !== "making") {
    table.markReady(sourceId, source.sizeBytes, recordOf(source));
  }
  markUsed(database, sourceId, source);
  return database;
}

function recordOf(source: PlantedSource): SourceRecord {
  return {
    files: source.files ?? [],
    lineage: source.lineage === null ? undefined : (source.lineage ?? []),
    savedWithoutLineage: source.savedWithoutLineage ?? false,
    ...(source.languageSettings === undefined ? {} : { languageSettings: source.languageSettings }),
  };
}

function markUsed(database: SqliteDatabase, sourceId: string, source: PlantedSource): void {
  database
    .prepare("UPDATE ios_source_data SET settled = ?, lease_count = ? WHERE source_id = ?")
    .run(source.settled === true ? 1 : 0, source.leases ?? 0, sourceId);
  if (source.keepsDatabase === false) {
    database
      .prepare("UPDATE ios_source_data SET keeps_database = NULL WHERE source_id = ?")
      .run(sourceId);
  }
}

export function plantReadySeed(
  database: SqliteDatabase,
  seed: Omit<PlantedSource, "state"> & { readonly udid: string },
): SqliteDatabase {
  return plantSource(database, seed);
}

/** why: a file with the exact bytes a test names, which `writeFileAtomic` cannot hold for a UTF-16 or binary one. */
export async function plantBytes(
  filesystem: MemoryFilesystem,
  path: string,
  bytes: Uint8Array,
): Promise<void> {
  await filesystem.mkdirp(path.slice(0, path.lastIndexOf("/")));
  await filesystem.writeFileStream(
    path,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  );
}

export async function readBytes(filesystem: MemoryFilesystem, path: string): Promise<Buffer> {
  const file = await filesystem.openFile(path);
  const chunks: Uint8Array[] = [];
  const reader = file.read().getReader();
  for (;;) {
    const piece = await reader.read();
    if (piece.done) break;
    chunks.push(piece.value);
  }
  await file.close();
  return Buffer.concat(chunks);
}

/** why: Apple's app database header and checksum rule (ADR 0104 §2), written once more here so a test checks the driver against an oracle and not against itself. */
export const APP_DATABASE_HEADER_BYTES = 100;

/** why: the checksum the rule gives for a body: the low 16 bits of the CRC, stored with `0xE000` set when they are 0, 1 or 2. */
export function appDatabaseChecksum(body: Uint8Array): number {
  const low = appDatabaseCrcLow(body);
  return low <= 2 ? low | 0xe000 : low;
}

export function appDatabaseCrcLow(body: Uint8Array): number {
  return crc32(body, 0x6e797267) & 0xffff;
}

/** why: a database file as the simulator writes it: `bdsl`, its checksum at 6, its length at 12; `checksum` and `length` override what a test makes wrong. */
export function appDatabaseBytes(
  body: Uint8Array,
  options: {
    readonly checksum?: number;
    readonly length?: number;
    readonly trailing?: number;
  } = {},
): Buffer {
  const length = APP_DATABASE_HEADER_BYTES + body.length;
  const bytes = Buffer.alloc(length + (options.trailing ?? 0));
  bytes.write("bdsl", 0, "latin1");
  bytes.writeUInt16LE(options.checksum ?? appDatabaseChecksum(body), 6);
  bytes.writeUInt32LE(options.length ?? length, 12);
  Buffer.from(body).copy(bytes, APP_DATABASE_HEADER_BYTES);
  return bytes;
}

// why: a leasing test throws the driver's own refusal and may not import this file past its entry.
export { IosVersionOutOfRangeError } from "./runtime-versions.js";

// why: the daemon's parity test holds the gateway's copy of the iOS download floor equal to the driver's, and may not import this file past its entry.
export {
  belowDownloadFloor,
  IOS_DOWNLOAD_FLOOR_VERSION,
  IosDownloadFloorError,
} from "./runtime-versions.js";
