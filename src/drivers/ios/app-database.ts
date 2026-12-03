import { crc32 } from "node:zlib";
import { DriverCrashError } from "../../core/index.js";
import type { Filesystem } from "../../ports/index.js";
import { readRange } from "./lineage-files.js";

/** why: ADR 0104 §1, I1: the header is 100 bytes, `bdsl` at 0, the checksum at 6 and the store's length at 12; the body the checksum covers starts after it. */
const HEADER_BYTES = 100;
const MAGIC = "bdsl";
const CHECKSUM_OFFSET = 6;
const LENGTH_OFFSET = 12;
const SEED = 0x6e797267;
/** why: one piece of the body is read whole and fed to the CRC, so memory stays bounded at any size. */
const PIECE_BYTES = 1_048_576;

interface Checksums {
  readonly computed: number;
  readonly stored: number;
}

/** why: the checksum rule of I1: the low 16 bits of the body's CRC, `0xE000` set when they are 0, 1 or 2; a file with another header is a format Simlock does not know. */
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

/** why: the rule fits an untouched file only when its stored checksum, which is never 0, 1 or 2 (no checksum), is the computed one (ADR 0104 §1). */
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
