import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";

import type { Filesystem } from "../../ports/index.js";

/**
 * why: `avdmanager list device` prints a profile's id, name, OEM and tag, but drops the
 * `deprecated` attribute of the SDK's own device definitions. Those definitions ship inside the
 * sdklib jar of the tools package `avdmanager` belongs to, so they are read from there, read-only.
 */
const DEFINITION_ENTRY = /^com\/android\/sdklib\/devices\/[^/]+\.xml$/;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/** why: the bounds of one read: bytes read from one jar, and bytes its definitions decompress to, in total. */
export interface SdkDefinitionLimits {
  readonly jarBytes: number;
  readonly definitionBytes: number;
}

const DEFAULT_LIMITS: SdkDefinitionLimits = {
  jarBytes: 32 * 1024 ** 2,
  definitionBytes: 16 * 1024 ** 2,
};

/**
 * why: Reads which SDK device definitions are deprecated, keyed by the id `avdmanager list device`
 * prints for them (`<d:id>`, else `<d:name>`). Tries each candidate jar in turn and answers from
 * the first that yields definitions; `undefined` when none does, and the caller then omits
 * `legacy` rather than guessing.
 */
export async function readSdkDeviceDeprecation(
  filesystem: Filesystem,
  avdmanager: string,
  limits: SdkDefinitionLimits = DEFAULT_LIMITS,
): Promise<ReadonlyMap<string, boolean> | undefined> {
  for (const path of await candidateJars(filesystem, avdmanager)) {
    const bytes = await readBounded(filesystem, path, limits.jarBytes);
    const deprecation = bytes === undefined ? undefined : deprecationOf(bytes, limits);
    if (deprecation !== undefined) return deprecation;
  }
  return undefined;
}

/**
 * why: `<package>/bin/avdmanager`, where the package is `cmdline-tools/<version>`, whose jars sit in
 * `lib/sdklib/`, or the legacy `tools`, whose `sdklib*.jar` sit straight in `lib/` (as
 * `AvdmanagerDeviceList` keys them).
 */
async function candidateJars(filesystem: Filesystem, avdmanager: string): Promise<string[]> {
  const lib = join(dirname(dirname(avdmanager)), "lib");
  let legacy: string[];
  try {
    legacy = (await filesystem.readdir(lib)).filter((name) => /^sdklib.*\.jar$/.test(name)).sort();
  } catch {
    legacy = [];
  }
  return [
    join(lib, "sdklib", "sdklib.core.jar"),
    join(lib, "sdklib", "tools.sdklib.jar"),
    ...legacy.map((name) => join(lib, name)),
  ];
}

function deprecationOf(
  jar: Buffer,
  limits: SdkDefinitionLimits,
): ReadonlyMap<string, boolean> | undefined {
  try {
    const deprecation = new Map<string, boolean>();
    let budget = limits.definitionBytes;
    for (const entry of definitionEntries(jar)) {
      const xml = entryBytes(jar, entry, budget);
      budget -= xml.length;
      for (const [id, deprecated] of parseDeviceDeprecation(xml.toString("utf8"))) {
        if (!deprecation.has(id)) deprecation.set(id, deprecated);
      }
    }
    return deprecation.size === 0 ? undefined : deprecation;
  } catch {
    return undefined;
  }
}

/** why: one `[id, deprecated]` pair per `<d:device>` element; the id is `<d:id>`, else `<d:name>`, as `avdmanager` prints it. */
function parseDeviceDeprecation(xml: string): Array<readonly [string, boolean]> {
  const pairs: Array<readonly [string, boolean]> = [];
  for (const match of xml.matchAll(/<d:device(\s[^>]*)?>([\s\S]*?)<\/d:device>/g)) {
    const attributes = match[1] ?? "";
    const body = match[2] ?? "";
    const id = textOf(body, "id") ?? textOf(body, "name");
    if (id === undefined) continue;
    pairs.push([id, /\sdeprecated\s*=\s*["']true["']/.test(attributes)]);
  }
  return pairs;
}

function textOf(body: string, tag: string): string | undefined {
  const text = new RegExp(`<d:${tag}>([^<]*)</d:${tag}>`).exec(body)?.[1]?.trim();
  return text === undefined || text === "" ? undefined : text;
}

/** why: counts the bytes as they arrive, so a file that grows past its stat size still stops at the bound. */
async function readBounded(
  filesystem: Filesystem,
  path: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  try {
    const file = await filesystem.openFile(path);
    try {
      if (file.size === 0 || file.size > maxBytes) return undefined;
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = file.read().getReader();
      for (;;) {
        const piece = await reader.read();
        if (piece.done) break;
        total += piece.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return undefined;
        }
        chunks.push(piece.value);
      }
      return Buffer.concat(chunks);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

interface ZipEntry {
  readonly localOffset: number;
  readonly method: number;
  readonly compressedSize: number;
}

/** why: where each device definition file of a zip archive is; throws on a malformed archive. */
function definitionEntries(zip: Buffer): ZipEntry[] {
  const end = endOfCentralDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new Error("zip central directory entry signature mismatch");
    }
    const nameLength = zip.readUInt16LE(offset + 28);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (DEFINITION_ENTRY.test(name)) {
      entries.push({
        compressedSize: zip.readUInt32LE(offset + 20),
        localOffset: zip.readUInt32LE(offset + 42),
        method: zip.readUInt16LE(offset + 10),
      });
    }
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return entries;
}

function endOfCentralDirectory(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - 22 - MAX_ZIP_COMMENT_BYTES);
  for (let offset = zip.length - 22; offset >= lowest; offset -= 1) {
    if (zip.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw new Error("zip end of central directory not found");
}

/** why: one entry's bytes; throws once they would pass what is left of the read's budget. */
function entryBytes(zip: Buffer, entry: ZipEntry, budget: number): Buffer {
  const { compressedSize, localOffset, method } = entry;
  if (zip.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
    throw new Error("zip local file header signature mismatch");
  }
  const start =
    localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
  const data = zip.subarray(start, start + compressedSize);
  if (method === STORED) {
    if (data.length > budget) throw new Error("device definitions pass the decompressed bound");
    return data;
  }
  if (method === DEFLATED) {
    // why: `maxOutputLength` makes zlib throw a RangeError instead of growing past the budget.
    return inflateRawSync(data, { maxOutputLength: Math.max(1, budget) });
  }
  throw new Error(`zip compression method ${method} is not supported`);
}
