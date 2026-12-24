const END_RECORD = 0x06054b50;
const END_RECORD_BYTES = 22;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_END_RECORD = 0x06064b50;
const FILE_HEADER = 0x02014b50;
const FILE_HEADER_BYTES = 46;
const ZIP64_EXTRA = 0x0001;
const IN_ZIP64 = 0xffffffff;
// why: measured on 2026-12-23, the list of files and the end record of Google's 38 archives take 0.7 to 7.6 KB, most under 4, and none has a comment. What is missing is read after it.
const TAIL_BYTES = 4 * 1024;
const MAX_DIRECTORY_BYTES = 5 * 1024 * 1024;

export type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

interface Directory {
  readonly entries: number;
  readonly start: number;
  readonly end: number;
}

/**
 * why: ADR 0148: what a zip takes once it is unpacked, added up from the list of files at its end, so
 * a few KB of a gigabyte archive are read. Rejects on anything that is not a whole, consistent
 * list: a size read from a broken one would be too small.
 */
export async function unpackedBytes(totalBytes: number, readRange: ReadRange): Promise<number> {
  const tailStart = Math.max(0, totalBytes - TAIL_BYTES);
  const tail = Buffer.from(await readRange(tailStart, totalBytes));
  const directory = findDirectory(tail, tailStart);
  if (directory.end - directory.start > MAX_DIRECTORY_BYTES) {
    throw new Error("The archive's list of files is too long");
  }
  const missing =
    directory.start < tailStart
      ? Buffer.from(await readRange(directory.start, tailStart))
      : Buffer.alloc(0);
  const from = Math.max(directory.start, tailStart) - tailStart;
  return sumOfFiles(
    Buffer.concat([missing, tail.subarray(from, directory.end - tailStart)]),
    directory.entries,
  );
}

function findDirectory(tail: Buffer, tailStart: number): Directory {
  const at = endRecordAt(tail);
  const narrow = {
    bytes: tail.readUInt32LE(at + 12),
    end: tailStart + at,
    entries: tail.readUInt16LE(at + 10),
    start: tail.readUInt32LE(at + 16),
  };
  const locatorAt = at - ZIP64_LOCATOR_BYTES;
  const wide = locatorAt >= 0 && tail.readUInt32LE(locatorAt) === ZIP64_LOCATOR;
  const { bytes, end, entries, start } = wide ? zip64Directory(tail, tailStart, locatorAt) : narrow;
  // why: the list ends where its end record starts; one that does not is another file's, or cut.
  if (start + bytes !== end || end > tailStart + at || end < tailStart) {
    throw new Error("The archive's list of files is not where its end says");
  }
  return { end, entries, start };
}

function endRecordAt(tail: Buffer): number {
  for (let at = tail.length - END_RECORD_BYTES; at >= 0; at -= 1) {
    if (
      tail.readUInt32LE(at) === END_RECORD &&
      at + END_RECORD_BYTES + tail.readUInt16LE(at + 20) === tail.length
    ) {
      return at;
    }
  }
  throw new Error("The archive has no end record");
}

function zip64Directory(
  tail: Buffer,
  tailStart: number,
  locatorAt: number,
): Directory & { readonly bytes: number } {
  const end = safe(tail.readBigUInt64LE(locatorAt + 8));
  const at = end - tailStart;
  if (tail.readUInt32LE(at) !== ZIP64_END_RECORD) {
    throw new Error("The archive has no zip64 end record");
  }
  return {
    bytes: safe(tail.readBigUInt64LE(at + 40)),
    end,
    entries: safe(tail.readBigUInt64LE(at + 32)),
    start: safe(tail.readBigUInt64LE(at + 48)),
  };
}

function sumOfFiles(directory: Buffer, entries: number): number {
  let at = 0;
  let total = 0;
  let seen = 0;
  while (at < directory.length) {
    if (directory.readUInt32LE(at) !== FILE_HEADER) throw new Error("Not a zip's list of files");
    const extraAt = at + FILE_HEADER_BYTES + directory.readUInt16LE(at + 28);
    const extraEnd = extraAt + directory.readUInt16LE(at + 30);
    const bytes = directory.readUInt32LE(at + 24);
    total += bytes === IN_ZIP64 ? zip64Bytes(directory.subarray(extraAt, extraEnd)) : bytes;
    at = extraEnd + directory.readUInt16LE(at + 32);
    seen += 1;
  }
  if (at !== directory.length || seen !== entries || !Number.isSafeInteger(total)) {
    throw new Error("The archive's list of files is not whole");
  }
  return total;
}

/** why: a file of 4 GiB or more keeps its size in the zip64 extra field, first in it. */
function zip64Bytes(extra: Buffer): number {
  for (let at = 0; at + 4 <= extra.length; at += 4 + extra.readUInt16LE(at + 2)) {
    if (extra.readUInt16LE(at) !== ZIP64_EXTRA) continue;
    const length = extra.readUInt16LE(at + 2);
    // why: a field too short for a size, or longer than what holds it, would give the bytes of the next one.
    if (length < 8 || at + 4 + length > extra.length) break;
    return safe(extra.readBigUInt64LE(at + 4));
  }
  throw new Error("A file in the archive has no size");
}

function safe(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error("A number in the archive is too large");
  return number;
}
