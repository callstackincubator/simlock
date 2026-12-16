import { basename, dirname, join } from "node:path";
import { once } from "node:events";
import { Readable, type Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type { Entry } from "tar-stream";

import type { Filesystem, PathDetails } from "./filesystem.js";
import { errorMessage } from "../../shared/error-message/index.js";

export interface UnpackOptions {
  readonly links: "refuse" | "skip";
  readonly strip: 0 | 1;
  /** why: a copy into an app's data replaces a file of the same name, as `tar -x` does; the default refuses it. */
  readonly replace?: boolean;
  /** why: the tar's first name is the entry's own, as `pack` with `top` writes it; a link is judged from inside that entry, not from `root`, and the entry itself is never a link. */
  readonly top?: boolean;
  /** why: a caller that stops waiting ends the unpack with the signal's reason, in the middle of an entry too. */
  readonly signal?: AbortSignal;
}

export interface PackOptions {
  readonly links: "refuse" | "skip";
  readonly top: boolean;
}

export interface UnpackResult {
  /** why: the sum of the written files' sizes. */
  readonly size: number;
}

/** why: one port reads and writes a folder as a tar stream, so one set of entry rules holds on every OS. */
export interface TreeArchive {
  /** why: rejects on the first entry of the folder `path` that `links` refuses, so a caller learns before it sends a byte. */
  check(path: string, links: "refuse" | "skip"): Promise<void>;
  /** why: the file or folder `path` as a tar stream; with `top` under its own name, else what is in it. */
  pack(path: string, options: PackOptions): ReadableStream<Uint8Array>;
  /** why: writes the tar's entries into the existing folder `root`, through the `Filesystem` port. */
  unpack(
    root: string,
    stream: ReadableStream<Uint8Array>,
    options: UnpackOptions,
  ): Promise<UnpackResult>;
}

const EXECUTABLE = 0o111;

// why: a `tar-stream` entry is not a Node `Readable`, so `Readable.toWeb` refuses it; its chunks are read through its own iterator.
function bodyOf(entry: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = entry[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async cancel() {
      await iterator.return?.();
    },
    async pull(controller) {
      const next = await iterator.next();
      if (next.done === true) controller.close();
      else controller.enqueue(new Uint8Array(next.value));
    },
  });
}

// why: a reader that went away destroys the archive, and its open entry then closes without a `drain`, so the writer stops at once on a destroyed entry, and otherwise waits for either event and stops on the second.
async function drained(sink: Writable): Promise<void> {
  if (sink.destroyed) throw new Error("The reader of the archive went away");
  const stop = new AbortController();
  try {
    await Promise.race([
      once(sink, "drain", { signal: stop.signal }),
      once(sink, "close", { signal: stop.signal }),
    ]);
  } finally {
    stop.abort();
  }
  if (sink.destroyed) throw new Error("The reader of the archive went away");
}

/** why: an entry the lease's folder cannot take, named by its path in the tar and the reason a person reads after it. */
export class TreeEntryError extends Error {
  readonly entry: string;
  readonly reason: string;

  constructor(entry: string, reason: string) {
    super(`${entry} ${reason}`);
    this.entry = entry;
    this.reason = reason;
    this.name = "TreeEntryError";
  }
}

function leavesFolder(name: string): TreeEntryError {
  return new TreeEntryError(name, "is a link whose target the folder cannot keep");
}

// why: a volume's own limit on a path or a link target is met only when the entry is made, under the root it is made in; the name is the sender's to shorten, whichever call met it, so every call of the unpack answers it here.
async function withinVolumeLimit<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENAMETOOLONG") throw error;
    throw new TreeEntryError(name, "has a path or a link target too long for this machine");
  }
}

/** why: bytes that are no tar, or end inside an entry. */
export class TreeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TreeFormatError";
  }
}

const MAX_ENTRIES = 100_000;
const MAX_NAME_BYTES = 255;
const MAX_PATH_BYTES = 1024;
const KINDS = new Set(["file", "directory", "symlink"]);

// why: a name that leads out of the folder is refused whatever the caller asked for, since leaving it out would hide an attack as a gap.
function requireInsideFolder(name: string): void {
  if (name.startsWith("/") || name.split("/").includes("..")) {
    throw new TreeEntryError(name, "leads outside the folder");
  }
}

function checkEntry(name: string, type: string | null | undefined): void {
  const segments = name.split("/");
  requireInsideFolder(name);
  if (name.includes("\\")) throw new TreeEntryError(name, "has a \\ in its name");
  if (
    Buffer.byteLength(name) > MAX_PATH_BYTES ||
    segments.some((segment) => Buffer.byteLength(segment) > MAX_NAME_BYTES)
  ) {
    throw new TreeEntryError(name, "has a name that is too long");
  }
  if (type !== undefined && type !== null && !KINDS.has(type)) {
    throw new TreeEntryError(name, "is not a file, folder or link");
  }
}

// why: a link is judged by the shape of its target alone, never by resolving a path, so no filesystem's rule for equal names can lead a link out: after empty and `.` segments are dropped, a target is `..` as many times as the link sits deep in the folder at most, then names only.
function linkLeavesFolder(target: string, depth: number): boolean {
  if (target === "" || target.startsWith("/") || target.includes("\\")) return true;
  if (/^[A-Za-z]:/.test(target)) return true;
  const segments = target.split("/").filter((segment) => segment !== "" && segment !== ".");
  const firstName = segments.findIndex((segment) => segment !== "..");
  const up = firstName === -1 ? segments.length : firstName;
  return up > depth || segments.slice(up).includes("..");
}

// why: how many folders a path sits in below the root, with empty and `.` segments left out as the filesystem leaves them out.
function depthOf(name: string): number {
  return name.split("/").filter((segment) => segment !== "" && segment !== ".").length - 1;
}

interface PendingLink {
  readonly name: string;
  readonly path: string;
  readonly target: string;
}

function countEntry(counted: { entries: number }, name: string): void {
  counted.entries += 1;
  if (counted.entries > MAX_ENTRIES) {
    throw new TreeEntryError(name, `is over the limit of ${String(MAX_ENTRIES)} entries`);
  }
}

type PackedEntry =
  | {
      readonly kind: "file";
      readonly name: string;
      readonly path: string;
      readonly executable: boolean;
    }
  | { readonly kind: "directory"; readonly name: string }
  | { readonly kind: "symlink"; readonly name: string; readonly target: string };

/** why: `tar-stream` loads on the first call, so a command that never moves a folder never loads it. */
export class NodeTreeArchive implements TreeArchive {
  readonly #filesystem: Filesystem;

  constructor(filesystem: Filesystem) {
    this.#filesystem = filesystem;
  }

  async check(path: string, links: "refuse" | "skip"): Promise<void> {
    for await (const _entry of this.#entries(path, { links, top: false })) {
      // why: the walk throws on the first entry that is refused; nothing else is asked of it here.
    }
  }

  pack(path: string, options: PackOptions): ReadableStream<Uint8Array> {
    const iterator = this.#packed(path, options);
    return new ReadableStream<Uint8Array>({
      async cancel() {
        await iterator.return(undefined);
      },
      async pull(controller) {
        const next = await iterator.next();
        if (next.done === true) controller.close();
        else controller.enqueue(next.value);
      },
    });
  }

  // why: the tar is written as fast as the reader takes it; `entry.write` waits for `drain`, so a folder of any size is held one chunk at a time.
  async *#packed(path: string, options: PackOptions): AsyncGenerator<Uint8Array, void> {
    const { pack } = await import("tar-stream");
    const archive = pack();
    const writing = (async () => {
      for await (const entry of this.#entries(path, options)) await this.#write(archive, entry);
      archive.finalize();
    })().catch((error: unknown) => archive.destroy(error as Error));
    try {
      for await (const chunk of archive) yield new Uint8Array(chunk as Buffer);
    } finally {
      archive.destroy();
      await writing;
    }
  }

  async #write(
    archive: ReturnType<Awaited<typeof import("tar-stream")>["pack"]>,
    entry: PackedEntry,
  ): Promise<void> {
    if (entry.kind !== "file") {
      archive.entry(
        entry.kind === "symlink"
          ? { linkname: entry.target, name: entry.name, type: "symlink" }
          : { mode: 0o755, name: entry.name, type: "directory" },
      );
      return;
    }
    const file = await this.#filesystem.openFile(entry.path);
    try {
      const sink = archive.entry({
        mode: entry.executable ? 0o755 : 0o644,
        name: entry.name,
        size: file.size,
        type: "file",
      });
      // why: a failure of the walk destroys the archive, and its open entry then raises the same error; the archive's own stream carries it to the reader.
      sink.on("error", () => undefined);
      let sent = 0;
      if (file.size > 0) {
        for await (const chunk of file.read({ end: file.size - 1, start: 0 })) {
          sent += chunk.byteLength;
          if (!sink.write(chunk)) await drained(sink);
        }
      }
      if (sent !== file.size) {
        throw new TreeEntryError(entry.name, "changed while it was read");
      }
      sink.end();
      await finished(sink);
    } finally {
      await file.close();
    }
  }

  // why: one walk decides what the folder holds, so `check` and `pack` refuse the same entries; the links come last, so a reader that makes them as they arrive never writes a file through one.
  async *#entries(path: string, options: PackOptions): AsyncGenerator<PackedEntry, void> {
    const counted = { entries: 0 };
    const details = await this.#filesystem.stat(path);
    if (details.kind === "file") {
      const name = basename(path);
      yield { executable: ((details.mode ?? 0) & EXECUTABLE) !== 0, kind: "file", name, path };
      return;
    }
    const links: PackedEntry[] = [];
    const prefix = options.top ? basename(path) : "";
    yield* this.#folder(path, { counted, depth: 0, links, options, prefix });
    yield* links;
  }

  async *#folder(
    path: string,
    walk: {
      readonly counted: { entries: number };
      readonly depth: number;
      readonly links: PackedEntry[];
      readonly options: PackOptions;
      readonly prefix: string;
    },
  ): AsyncGenerator<PackedEntry, void> {
    const names = (await this.#filesystem.readdir(path)).sort();
    if (names.length === 0 && walk.prefix !== "") yield { kind: "directory", name: walk.prefix };
    for (const child of names) yield* this.#child(path, child, walk);
  }

  async *#child(
    path: string,
    child: string,
    walk: {
      readonly counted: { entries: number };
      readonly depth: number;
      readonly links: PackedEntry[];
      readonly options: PackOptions;
      readonly prefix: string;
    },
  ): AsyncGenerator<PackedEntry, void> {
    const name = walk.prefix === "" ? child : `${walk.prefix}/${child}`;
    const childPath = join(path, child);
    if (!this.#nameKept(name, walk.options)) return;
    countEntry(walk.counted, name);
    const details = await this.#filesystem.lstat(childPath);
    if (details.kind === "directory") {
      yield* this.#folder(childPath, { ...walk, depth: walk.depth + 1, prefix: name });
      return;
    }
    const entry = await this.#leaf(childPath, name, details, walk);
    if (entry?.kind === "symlink") walk.links.push(entry);
    else if (entry !== undefined) yield entry;
  }

  // why: a name no reader can take (a `\`, a name over the limits) is refused when the folder is one the caller can fix, and left out when it was written by a command (`skip`), with everything under it.
  #nameKept(name: string, options: PackOptions): boolean {
    try {
      checkEntry(name, undefined);
      return true;
    } catch (error: unknown) {
      if (options.links === "skip" && error instanceof TreeEntryError) return false;
      throw error;
    }
  }

  // why: a file or a link is kept here, and what is no file is refused, or left out when the caller asked for `skip`; so is a link whose target has the wrong shape for where it sits.
  async #leaf(
    path: string,
    name: string,
    details: PathDetails,
    walk: { readonly depth: number; readonly options: PackOptions },
  ): Promise<PackedEntry | undefined> {
    if (details.kind === "file") {
      return { executable: (details.mode & EXECUTABLE) !== 0, kind: "file", name, path };
    }
    if (details.kind === "symlink") {
      const target = await this.#filesystem.readlink(path);
      if (!linkLeavesFolder(target, walk.depth)) return { kind: "symlink", name, target };
      if (walk.options.links === "refuse") throw leavesFolder(name);
      return undefined;
    }
    if (walk.options.links === "refuse") {
      throw new TreeEntryError(name, "is not a file, folder or link");
    }
    return undefined;
  }

  async unpack(
    root: string,
    stream: ReadableStream<Uint8Array>,
    options: UnpackOptions,
  ): Promise<UnpackResult> {
    const { extract } = await import("tar-stream");
    const extractor = extract();
    const source = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]);
    // why: an error the parser or an entry's own stream raises means the bytes are no good; one the body or the filesystem raises is the caller's own.
    const parsing = new Set<unknown>();
    let bodyError: unknown;
    extractor.on("error", (error) => parsing.add(error));
    source.on("error", (error) => {
      bodyError = error;
      extractor.destroy(error);
    });
    source.pipe(extractor);
    const { signal } = options;
    // why: destroying the source ends the entry being written and the parser with the same error, which the catch below passes on as the caller's own.
    const stop = () => source.destroy(signal?.reason as Error);
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    try {
      return await this.#writeEntries(root, extractor, parsing, options);
    } catch (error: unknown) {
      if (error === bodyError || !parsing.has(error)) throw error;
      throw new TreeFormatError(errorMessage(error));
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  async #writeEntries(
    root: string,
    extractor: ReturnType<Awaited<typeof import("tar-stream")>["extract"]>,
    parsing: Set<unknown>,
    options: UnpackOptions,
  ): Promise<UnpackResult> {
    let size = 0;
    const counted = { entries: 0 };
    // why: links are made after every file and folder, so none is ever written through.
    const links: PendingLink[] = [];
    const checked = new Set<string>();
    for await (const entry of extractor) {
      entry.on("error", (error) => parsing.add(error));
      countEntry(counted, entry.header.name);
      if (!this.#entryKept(entry, options)) {
        entry.resume();
        continue;
      }
      size += await withinVolumeLimit(entry.header.name, () =>
        this.#place(root, entry, {
          checked,
          links,
          replace: options.replace === true,
          skipLeaving: options.links === "skip",
          top: options.top === true,
        }),
      );
    }
    for (const link of links) await withinVolumeLimit(link.name, () => this.#link(link, options));
    return { size };
  }

  // why: an entry no reader can take (a `\`, a name over the limits, a hard link, a FIFO) is refused when the caller can fix its sender, and left out, with everything under its name, when the tar was written by a command or an app (`skip`).
  #entryKept(entry: Entry, options: UnpackOptions): boolean {
    requireInsideFolder(entry.header.name);
    try {
      checkEntry(entry.header.name, entry.header.type);
      return true;
    } catch (error: unknown) {
      if (options.links === "skip" && error instanceof TreeEntryError) return false;
      throw error;
    }
  }

  // why: one entry of the tar becomes a file, a folder or a link waiting for the end; the bytes it wrote are answered.
  async #place(
    root: string,
    entry: Entry,
    state: {
      checked: Set<string>;
      links: PendingLink[];
      replace: boolean;
      skipLeaving: boolean;
      top: boolean;
    },
  ): Promise<number> {
    const { replace } = state;
    const relative = entry.header.name.replace(/^(\.\/)+/, "");
    // why: `tar` on macOS adds `./` as the top entry and `._name` files of resource metadata; neither is part of the folder.
    if (relative === "" || relative === "." || basename(relative).startsWith("._")) {
      entry.resume();
      return 0;
    }
    const path = join(root, relative);
    await this.#requireNoLinkAbove(root, relative, entry.header.name, state.checked);
    if (entry.header.type === "symlink") {
      await this.#queueLink(entry, path, relative, state);
      return 0;
    }
    if (entry.header.type === "directory") {
      await this.#filesystem.mkdirp(path, { mode: 0o755 });
      entry.resume();
      return 0;
    }
    await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
    if (replace) await this.#removeFile(path);
    const executable = ((entry.header.mode ?? 0) & EXECUTABLE) !== 0;
    return this.#filesystem.writeFileStream(path, bodyOf(entry), {
      mode: executable ? 0o755 : 0o644,
    });
  }

  // why: a link that was in the folder before the unpack would carry a write below it out of the folder, so none of the folders above an entry may be one; a folder this unpack made is not asked twice.
  async #requireNoLinkAbove(root: string, relative: string, name: string, checked: Set<string>) {
    let current = root;
    for (const segment of dirname(relative) === "." ? [] : dirname(relative).split(/[\\/]/)) {
      current = join(current, segment);
      if (checked.has(current)) continue;
      const found = await this.#filesystem.lstat(current).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (found === undefined) return;
      if (found.kind === "symlink") throw new TreeEntryError(name, "lies below a link");
      checked.add(current);
    }
  }

  // why: the file is removed, not opened for writing, so a link of that name is replaced and never followed out of the folder; a folder of that name stays and the write then fails.
  async #removeFile(path: string): Promise<void> {
    const found = await this.#filesystem.lstat(path).catch(() => undefined);
    if (found !== undefined && (found.kind === "file" || found.kind === "symlink")) {
      await this.#filesystem.rm(path);
    }
  }

  // why: a link waits for the end of the tar; its target is judged by its shape here, before any link exists, and its folder is made now so that a link of that folder's own name finds it taken.
  async #queueLink(
    entry: Entry,
    path: string,
    relative: string,
    state: { links: PendingLink[]; replace: boolean; skipLeaving: boolean; top: boolean },
  ) {
    const target = entry.header.linkname ?? "";
    // why: with `top`, the first name is the pulled entry's own, so a link sits one folder less deep than the root makes it, and the entry itself, at depth -1, has no folder to stay in.
    const depth = depthOf(relative) - (state.top ? 1 : 0);
    if (depth < 0 || linkLeavesFolder(target, depth)) {
      // why: a tar a command or an app wrote cannot be fixed by its reader, so a caller that asked for `skip` takes the folder without the link (ADR 0100 §2).
      if (!state.skipLeaving) throw leavesFolder(entry.header.name);
      entry.resume();
      return;
    }
    await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
    // why: a copy that replaces files replaces a link of the same name too, so the same folder can be copied twice.
    if (state.replace) await this.#removeFile(path);
    state.links.push({ name: entry.header.name, path, target });
    entry.resume();
  }

  // why: `symlink` never replaces what is there, so a link that takes the name of another entry, or of another link, fails `EEXIST` whatever spelling the volume reads as equal;
  async #link(link: PendingLink, options: UnpackOptions) {
    try {
      await this.#filesystem.symlink(link.target, link.path);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        throw new TreeEntryError(link.name, "is a link that takes the name of another entry");
      }
      if (code !== "EPERM") throw error;
      // why: a Windows account that may not create links still takes the folder when the caller asked for what can be kept.
      if (options.links === "skip") return;
      throw new TreeEntryError(link.name, "is a link, which this machine cannot store");
    }
  }
}
