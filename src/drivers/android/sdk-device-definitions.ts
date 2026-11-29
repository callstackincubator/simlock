import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";

import type { Filesystem } from "../../ports/index.js";

/**
 * why: `avdmanager list device` prints a profile's id, name, OEM and tag, but drops the
 * `deprecated` attribute of the SDK's own device definitions. Those definitions ship inside the
 * cmdline-tools jar beside `avdmanager`, so they are read from there, read-only.
 */
const DEFINITION_JARS = ["sdklib.core.jar", "tools.sdklib.jar"] as const;
const DEFINITION_ENTRY = /^com\/android\/sdklib\/devices\/[^/]+\.xml$/;
const MAX_JAR_BYTES = 64 * 1024 ** 2;
const MAX_ENTRY_BYTES = 8 * 1024 ** 2;
const MAX_ZIP_COMMENT_BYTES = 0xffff;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/**
 * why: Reads which SDK device definitions are deprecated, keyed by the id `avdmanager list device`
 * prints for them (`<d:id>`, else `<d:name>`). Answers `undefined` when the jar is absent,
 * oversized or unreadable: the caller then omits `legacy` rather than guessing.
 */
export async function readSdkDeviceDeprecation(
  filesystem: Filesystem,
  avdmanager: string,
): Promise<ReadonlyMap<string, boolean> | undefined> {
  const libDirectory = join(dirname(avdmanager), "..", "lib", "sdklib");
  for (const jar of DEFINITION_JARS) {
    const path = join(libDirectory, jar);
    const bytes = await readBounded(filesystem, path);
    if (bytes === undefined) continue;
    return deprecationOf(bytes);
  }
  return undefined;
}

function deprecationOf(jar: Buffer): ReadonlyMap<string, boolean> | undefined {
  try {
    const deprecation = new Map<string, boolean>();
    for (const [id, deprecated] of definitionEntries(jar).flatMap(parseDeviceDeprecation)) {
      if (!deprecation.has(id)) deprecation.set(id, deprecated);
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

async function readBounded(filesystem: Filesystem, path: string): Promise<Buffer | undefined> {
  try {
    const file = await filesystem.openFile(path);
    try {
      if (file.size === 0 || file.size > MAX_JAR_BYTES) return undefined;
      const chunks: Uint8Array[] = [];
      const reader = file.read().getReader();
      for (;;) {
        const piece = await reader.read();
        if (piece.done) break;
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

/** why: the device definition files of a zip archive, decompressed; throws on a malformed archive. */
function definitionEntries(zip: Buffer): string[] {
  const end = endOfCentralDirectory(zip);
  const count = zip.readUInt16LE(end + 10);
  let offset = zip.readUInt32LE(end + 16);
  const entries: string[] = [];
  for (let index = 0; index < count; index += 1) {
    if (zip.readUInt32LE(offset) !== CENTRAL_DIRECTORY_ENTRY) {
      throw new Error("zip central directory entry signature mismatch");
    }
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (!DEFINITION_ENTRY.test(name) || size > MAX_ENTRY_BYTES) continue;
    entries.push(entryText(zip, localOffset, method, compressedSize));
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

function entryText(
  zip: Buffer,
  localOffset: number,
  method: number,
  compressedSize: number,
): string {
  if (zip.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
    throw new Error("zip local file header signature mismatch");
  }
  const start =
    localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
  const data = zip.subarray(start, start + compressedSize);
  if (method === STORED) return data.toString("utf8");
  if (method === DEFLATED) {
    return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES }).toString("utf8");
  }
  throw new Error(`zip compression method ${method} is not supported`);
}
