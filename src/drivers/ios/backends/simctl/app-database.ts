import { join } from "node:path";
import { crc32 } from "node:zlib";
import { DriverCrashError } from "../../../../driver-api/index.js";
import type { Filesystem } from "../../../../ports/filesystem/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import { readRange } from "./lineage-files.js";

/** why: ADR 0104 §2: the header is 100 bytes, `bdsl` at 0, the checksum at 6 and the store's length at 12; the body the checksum covers starts after it. */
const HEADER_BYTES = 100;
const MAGIC = "bdsl";
const CHECKSUM_OFFSET = 6;
const LENGTH_OFFSET = 12;
const SEED = 0x6e797267;
/** why: one piece of the body is read whole and fed to the CRC, so memory stays bounded at any size. */
const PIECE_BYTES = 1_048_576;

/** why: the file name of a simulator's app database (LaunchServices), shared by the copy and the boot check. */
export const APP_DATABASE_FILE = /^com\.apple\.LaunchServices-.*\.csstore$/;

interface Checksums {
  readonly computed: number;
  readonly stored: number;
}

/** why: the checksum rule (ADR 0104 §2): the low 16 bits of the body's CRC, `0xE000` set when they are 0, 1 or 2; a file with another header is a format Simlock does not know. */
async function checksumsOf(filesystem: Filesystem, path: string): Promise<Checksums | undefined> {
  const { size } = await filesystem.stat(path);
  if (size < HEADER_BYTES) return undefined;
  const header = await readRange(filesystem, path, 0, HEADER_BYTES - 1);
  const length = header.readUInt32LE(LENGTH_OFFSET);
  if (header.toString("latin1", 0, MAGIC.length) !== MAGIC) return undefined;
  if (length < HEADER_BYTES || length > size) return undefined;
  let crc = SEED;
  for (let start = HEADER_BYTES; start < length; start += PIECE_BYTES) {
    const end = Math.min(start + PIECE_BYTES, length) - 1;
    crc = crc32(await readRange(filesystem, path, start, end), crc);
  }
  const low = crc & 0xffff;
  return { computed: low <= 2 ? low | 0xe000 : low, stored: header.readUInt16LE(CHECKSUM_OFFSET) };
}

/** why: the rule fits an untouched file only when its stored checksum, which is never 0, 1 or 2 (no checksum), is the computed one (ADR 0104 §2). */
export async function appDatabaseFits(filesystem: Filesystem, path: string): Promise<boolean> {
  const sums = await checksumsOf(filesystem, path);
  return sums !== undefined && sums.stored > 2 && sums.stored === sums.computed;
}

/** why: after the UDID swap the body changed, so the two bytes at offset 6 are written again; the simulator throws away a database whose checksum is wrong. */
export async function writeAppDatabaseChecksum(
  filesystem: Filesystem,
  path: string,
): Promise<void> {
  const sums = await checksumsOf(filesystem, path);
  if (sums === undefined) throw new DriverCrashError(`${path} is no longer an app database`);
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(sums.computed);
  await filesystem.writeAt(path, CHECKSUM_OFFSET, bytes);
}

/** why: the identity (`dev:ino`) of each app database in a simulator's folder, or undefined when the folder or a file cannot be read: a check that cannot look says nothing. */
async function appDatabaseIdentities(
  filesystem: Filesystem,
  folder: string,
): Promise<ReadonlyMap<string, string> | undefined> {
  try {
    const found = new Map<string, string>();
    for (const entry of await filesystem.readdir(folder)) {
      if (APP_DATABASE_FILE.test(entry)) {
        found.set(entry, (await filesystem.stat(join(folder, entry))).identity);
      }
    }
    return found;
  } catch {
    return undefined;
  }
}

/**
 * why: a kept database keeps its identity through the boot, and a rebuilt one does not,
 * so a runtime that refuses a kept database shows in the log, once, instead of in every lease's wait.
 */
export class AppDatabaseWatch {
  readonly #deviceRoot: string;
  readonly #filesystem: Filesystem;
  readonly #logger: Logger | undefined;
  readonly #warned = new Set<string>();

  constructor(options: {
    readonly deviceRoot: string;
    readonly filesystem: Filesystem;
    readonly logger: Logger | undefined;
  }) {
    this.#deviceRoot = options.deviceRoot;
    this.#filesystem = options.filesystem;
    this.#logger = options.logger;
  }

  /** why: the identities before the boot; answers what `after` is given back. */
  before(udid: string): Promise<ReadonlyMap<string, string> | undefined> {
    return appDatabaseIdentities(this.#filesystem, this.#folder(udid));
  }

  async after(
    udid: string,
    runtimeId: string,
    before: ReadonlyMap<string, string> | undefined,
  ): Promise<void> {
    if (before === undefined || before.size === 0 || this.#warned.has(runtimeId)) return;
    const after = await appDatabaseIdentities(this.#filesystem, this.#folder(udid));
    if (after === undefined) return;
    if (![...before].some(([name, identity]) => after.get(name) !== identity)) return;
    this.#warned.add(runtimeId);
    this.#logger?.warn(
      `the simulator rebuilt the app database of ${udid} (${runtimeId}); a boot on this runtime takes as long as before`,
    );
  }

  #folder(udid: string): string {
    return join(this.#deviceRoot, udid, "data", "var", "db", "lsd");
  }
}
