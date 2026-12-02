import { basename, dirname, join, posix } from "node:path";
import { once } from "node:events";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type { Entry } from "tar-stream";

import type { Filesystem, PathDetails } from "./filesystem.js";
import { errorMessage } from "../shared/index.js";

export interface UnpackOptions {
  readonly links: "refuse" | "skip";
  readonly strip: 0 | 1;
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

/** why: an entry the lease's folder cannot take, named by its path in the tar and the reason a person reads after it. */
export class TreeEntryError extends Error {
  constructor(
    readonly entry: string,
    readonly reason: string,
  ) {
    super(`${entry} ${reason}`);
    this.name = "TreeEntryError";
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

function checkEntry(name: string, type: string | null | undefined): void {
  const segments = name.split("/");
  if (name.startsWith("/") || segments.includes("..")) {
    throw new TreeEntryError(name, "leads outside the folder");
  }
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

// why: a link is kept only when its target, read from the folder the link is in, stays inside the unpacked folder.
function linkStaysInside(folder: string, linkname: string): boolean {
  const target = posix.normalize(posix.join(folder, linkname));
  return !(linkname.startsWith("/") || target === ".." || target.startsWith("../"));
}

function checkLink(name: string, folder: string, linkname: string): void {
  if (!linkStaysInside(folder, linkname)) {
    throw new TreeEntryError(name, "is a link that leads outside the folder");
  }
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
          if (!sink.write(chunk)) await once(sink, "drain");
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

  // why: one walk decides what the folder holds, so `check` and `pack` refuse the same entries.
  async *#entries(path: string, options: PackOptions): AsyncGenerator<PackedEntry, void> {
    const counted = { entries: 0 };
    const details = await this.#filesystem.stat(path);
    if (details.kind === "file") {
      const name = basename(path);
      yield { executable: ((details.mode ?? 0) & EXECUTABLE) !== 0, kind: "file", name, path };
      return;
    }
    yield* this.#folder(path, options.top ? basename(path) : "", options, counted);
  }

  async *#folder(
    path: string,
    prefix: string,
    options: PackOptions,
    counted: { entries: number },
  ): AsyncGenerator<PackedEntry, void> {
    const names = (await this.#filesystem.readdir(path)).sort();
    if (names.length === 0 && prefix !== "") yield { kind: "directory", name: prefix };
    for (const child of names) {
      const name = prefix === "" ? child : `${prefix}/${child}`;
      const childPath = join(path, child);
      checkEntry(name, undefined);
      countEntry(counted, name);
      const details = await this.#filesystem.lstat(childPath);
      if (details.kind === "directory") {
        yield* this.#folder(childPath, name, options, counted);
        continue;
      }
      const entry = await this.#leaf(childPath, name, details, options);
      if (entry !== undefined) yield entry;
    }
  }

  // why: a file, or a link that stays inside, is kept; a link that leads out and what is no file is refused, or left out when the caller asked for `skip`.
  async #leaf(
    path: string,
    name: string,
    details: PathDetails,
    options: PackOptions,
  ): Promise<PackedEntry | undefined> {
    if (details.kind === "file") {
      return { executable: (details.mode & EXECUTABLE) !== 0, kind: "file", name, path };
    }
    if (details.kind === "symlink") {
      const target = await this.#filesystem.readlink(path);
      if (linkStaysInside(dirname(name), target)) return { kind: "symlink", name, target };
      if (options.links === "refuse") {
        throw new TreeEntryError(name, "is a link that leads outside the folder");
      }
      return undefined;
    }
    if (options.links === "refuse") throw new TreeEntryError(name, "is not a file, folder or link");
    return undefined;
  }

  async unpack(
    root: string,
    stream: ReadableStream<Uint8Array>,
    _options: UnpackOptions,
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
    try {
      return await this.#writeEntries(root, extractor, parsing);
    } catch (error: unknown) {
      if (error === bodyError || !parsing.has(error)) throw error;
      throw new TreeFormatError(errorMessage(error));
    }
  }

  async #writeEntries(
    root: string,
    extractor: ReturnType<Awaited<typeof import("tar-stream")>["extract"]>,
    parsing: Set<unknown>,
  ): Promise<UnpackResult> {
    let size = 0;
    const counted = { entries: 0 };
    // why: links are made after every file, so a link never redirects a file that comes later in the tar.
    const links: PendingLink[] = [];
    for await (const entry of extractor) {
      entry.on("error", (error) => parsing.add(error));
      checkEntry(entry.header.name, entry.header.type);
      countEntry(counted, entry.header.name);
      size += await this.#place(root, entry, links);
    }
    for (const link of links) await this.#link(link);
    return { size };
  }

  // why: one entry of the tar becomes a file, a folder or a link waiting for the end; the bytes it wrote are answered.
  async #place(root: string, entry: Entry, links: PendingLink[]): Promise<number> {
    const relative = entry.header.name.replace(/^(\.\/)+/, "");
    // why: `tar` on macOS adds `./` as the top entry and `._name` files of resource metadata; neither is part of the folder.
    if (relative === "" || relative === "." || basename(relative).startsWith("._")) {
      entry.resume();
      return 0;
    }
    const path = join(root, relative);
    if (entry.header.type === "symlink") {
      const target = entry.header.linkname ?? "";
      checkLink(entry.header.name, dirname(relative), target);
      await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
      links.push({ name: entry.header.name, path, target });
      entry.resume();
      return 0;
    }
    if (entry.header.type === "directory") {
      await this.#filesystem.mkdirp(path, { mode: 0o755 });
      entry.resume();
      return 0;
    }
    await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
    const executable = ((entry.header.mode ?? 0) & EXECUTABLE) !== 0;
    return this.#filesystem.writeFileStream(path, bodyOf(entry), {
      mode: executable ? 0o755 : 0o644,
    });
  }

  async #link(link: PendingLink) {
    try {
      await this.#filesystem.rm(link.path);
      await this.#filesystem.symlink(link.target, link.path);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      throw new TreeEntryError(link.name, "is a link, which this machine cannot store");
    }
  }
}
