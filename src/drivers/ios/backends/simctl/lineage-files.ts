import { DriverCrashError } from "../../../../driver-api/index.js";
import { isMissingPathError, type Filesystem } from "../../../../ports/filesystem/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import type { SqliteOpener } from "../../../../ports/storage/index.js";
import type { SourceFile } from "./source-data.js";
import { SWAP_OVERLAP_BYTES, namesLineage, swapLineage, type LineageSwap } from "./udid-swap.js";
import { errorMessage, withoutFinalStop } from "../../../../shared/error-message/index.js";

/** why: a window is read whole, so this bounds memory at any file size. */
const WINDOW_BYTES = 1_048_576;

const WAL_SUFFIX = "-wal";

export interface SwapCounts {
  readonly files: number;
  readonly links: number;
  readonly missing: number;
  readonly unreadable: number;
}

/** why: ADR 0076 §3: before its first boot a copy's recorded files and links name its own UDID in place of the lineage's, each keeping its length; an unreadable file is left, and a missing one has nothing left to swap (#1714). */
export async function swapCopyFiles(
  filesystem: Filesystem,
  folder: string,
  files: readonly SourceFile[],
  swap: LineageSwap,
): Promise<SwapCounts> {
  const counts = { files: 0, links: 0, missing: 0, unreadable: 0 };
  for (const file of files) {
    const path = `${folder}/${file.relativePath}`;
    if (file.kind === "unreadable") {
      counts.unreadable += 1;
      continue;
    }
    try {
      await swapEntry(filesystem, path, file.kind, swap);
    } catch (error: unknown) {
      if (!isMissingPathError(error)) throw error;
      counts.missing += 1;
      continue;
    }
    if (file.kind === "link") counts.links += 1;
    else counts.files += 1;
  }
  return counts;
}

async function swapEntry(
  filesystem: Filesystem,
  path: string,
  kind: "file" | "link",
  swap: LineageSwap,
): Promise<void> {
  if (kind === "link") {
    const target = Buffer.from(await filesystem.readlink(path));
    const swapped = swapLineage(target, swap);
    checkLength(path, target, swapped);
    if (!target.equals(swapped)) {
      await filesystem.replaceSymlink(path, Buffer.from(swapped).toString());
    }
    return;
  }
  await eachWindow(filesystem, path, async (window, start) => {
    const swapped = swapLineage(window, swap);
    checkLength(path, window, swapped);
    if (!window.equals(swapped)) await filesystem.writeAt(path, start, swapped);
    return false;
  });
}

function checkLength(path: string, before: Uint8Array, after: Uint8Array): void {
  if (before.length !== after.length) {
    throw new DriverCrashError(`swapping UDIDs in ${path} changed its length`);
  }
}

export interface RecordOptions {
  readonly filesystem: Filesystem;
  /** why: the source's UDID folder; recorded paths are relative to it. */
  readonly folder: string;
  readonly lineage: readonly string[];
  readonly logger: Logger | undefined;
  readonly sqlite: SqliteOpener | undefined;
  readonly udid: string;
}

/**
 * why: ADR 0076 §2: when a source is made every WAL in it is flushed into its database, and the files and links that name a lineage UDID are found once and recorded, so a copy patches only those.
 */
export async function recordLineageFiles(options: RecordOptions): Promise<readonly SourceFile[]> {
  const files: SourceFile[] = [];
  await visitFolder(options, options.folder, "", files);
  return files;
}

async function visitFolder(
  options: RecordOptions,
  directory: string,
  relative: string,
  files: SourceFile[],
): Promise<void> {
  // why: a database and its WAL are siblings, and a database is read only after its WAL is flushed into it (ADR 0076 §2); a flush closes SQLite, which deletes the `-shm`, so the folder is listed again once every WAL in it is flushed.
  for (const name of (await options.filesystem.readdir(directory)).sort()) {
    if (!name.endsWith(WAL_SUFFIX)) continue;
    const path = `${directory}/${name}`;
    if ((await options.filesystem.lstat(path)).kind === "file") await flushWal(options, path);
  }
  const names = (await options.filesystem.readdir(directory)).sort();
  for (const name of names) {
    const path = `${directory}/${name}`;
    const relativePath = relative === "" ? name : `${relative}/${name}`;
    // why: CoreSimulator writes a clone's plists atomically, so a `*.sb-*` temp file is listed and renamed away before this walk reaches it.
    const details = await options.filesystem.lstat(path).catch((error: unknown) => {
      if (isMissingPathError(error)) return undefined;
      throw error;
    });
    if (details === undefined) continue;
    if (details.kind === "directory") {
      await visitFolder(options, path, relativePath, files);
      continue;
    }
    const kind = await recordedKind(options, path, details.kind);
    if (kind !== undefined) files.push({ kind, relativePath });
  }
}

/** why: a link is recorded when its target names the lineage; a WAL is never recorded; any other file is recorded when its bytes name it or cannot be read. */
async function recordedKind(
  options: RecordOptions,
  path: string,
  entry: string,
): Promise<SourceFile["kind"] | undefined> {
  if (entry === "symlink") {
    const target = await options.filesystem.readlink(path);
    return namesLineage(Buffer.from(target), options.lineage) ? "link" : undefined;
  }
  if (entry !== "file") return undefined;
  if (path.endsWith(WAL_SUFFIX)) return undefined;
  return classify(options, path);
}

async function flushWal(options: RecordOptions, wal: string): Promise<void> {
  if (options.sqlite === undefined) return;
  const database = wal.slice(0, -WAL_SUFFIX.length);
  try {
    const opened = await options.sqlite.open(database, { readOnly: false });
    try {
      opened.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      opened.close();
    }
  } catch (error: unknown) {
    options.logger?.warn(`could not flush ${database}: ${errorMessage(error)}`);
    return;
  }
  const left = await options.filesystem.stat(wal).then(
    (found) => found.size,
    (error: unknown) => {
      if (isMissingPathError(error)) return 0;
      throw error;
    },
  );
  if (left > 0) {
    options.logger?.warn(`WAL ${wal} still holds frames after the flush; left unpatched`);
  }
}

async function classify(
  options: RecordOptions,
  path: string,
): Promise<"file" | "unreadable" | undefined> {
  try {
    const names = await eachWindow(options.filesystem, path, (window) =>
      Promise.resolve(namesLineage(window, options.lineage)),
    );
    return names ? "file" : undefined;
  } catch (error: unknown) {
    // why: a file renamed away after the walk's lstat names nothing a copy could swap (#1714).
    if (isMissingPathError(error)) return undefined;
    options.logger?.warn(
      `could not read ${path} in source ${options.udid}: ${withoutFinalStop(errorMessage(error))}; recorded as unreadable`,
    );
    return "unreadable";
  }
}

/** why: windows overlap by one UDID in UTF-16 less a byte, so a UDID spanning two reads is whole in one; `visit` answers true to stop. */
async function eachWindow(
  filesystem: Filesystem,
  path: string,
  visit: (window: Buffer, start: number) => Promise<boolean>,
): Promise<boolean> {
  const { size } = await filesystem.stat(path);
  for (let start = 0; start < size; start += WINDOW_BYTES) {
    const end = Math.min(start + WINDOW_BYTES + SWAP_OVERLAP_BYTES, size) - 1;
    if (await visit(await readRange(filesystem, path, start, end), start)) return true;
  }
  return false;
}

export async function readRange(
  filesystem: Filesystem,
  path: string,
  start: number,
  end: number,
): Promise<Buffer> {
  const file = await filesystem.openFile(path);
  const chunks: Uint8Array[] = [];
  const reader = file.read({ end, start }).getReader();
  for (;;) {
    const piece = await reader.read();
    if (piece.done) break;
    chunks.push(piece.value);
  }
  return Buffer.concat(chunks);
}
