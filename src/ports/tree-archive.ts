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
// why: a link target is a path, and one longer than the longest path is no honest link; the walk of a target costs its length.
const MAX_LINK_TARGET_BYTES = 4096;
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

const MAX_LINK_HOPS = 40;

function targetLeadsOut(target: string): boolean {
  return target.startsWith("/") || target.includes("\\") || /^[A-Za-z]:/.test(target);
}

// why: one segment of a link target, read from the folder `stack` holds: `out` when it leaves the folder, the segments of the link it names when it is another link of the folder, else nothing.
function stepInto(
  links: ReadonlyMap<string, string>,
  stack: string[],
  segment: string,
): "out" | string[] | undefined {
  if (segment === "" || segment === ".") return undefined;
  if (segment === "..") return stack.pop() === undefined ? "out" : undefined;
  stack.push(segment);
  const through = links.get(stack.join("/"));
  if (through === undefined) return undefined;
  stack.pop();
  return targetLeadsOut(through) ? "out" : through.split("/");
}

// why: a link target is read as the machine unpacking it reads it, one segment at a time, so a segment that is another link of the folder is followed to where it points; `\` and a drive letter lead out on Windows.
function linkStaysInside(
  links: ReadonlyMap<string, string>,
  folder: string,
  linkname: string,
): boolean {
  if (targetLeadsOut(linkname)) return false;
  const stack = folder === "." || folder === "" ? [] : folder.split("/");
  const pending = linkname.split("/");
  let hops = 0;
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    const step = stepInto(links, stack, segment);
    if (step === "out") return false;
    if (step === undefined) continue;
    hops += 1;
    if (hops > MAX_LINK_HOPS) return false;
    pending.unshift(...step);
  }
  return true;
}

// why: a link made below another link is written through it, so such a link leaves the folder as the first one does.
function hasLinkAbove(links: ReadonlyMap<string, string>, name: string): boolean {
  const segments = name.split("/");
  for (let length = 1; length < segments.length; length += 1) {
    if (links.has(segments.slice(0, length).join("/"))) return true;
  }
  return false;
}

// why: APFS and NTFS read two spellings that differ in case or Unicode form as one name (ς and σ too), so links are compared folded, as the machine unpacking them would find them.
function folded(path: string): string {
  return path.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
}

/** why: the names of the links, by their path in the folder, that lead out of it once every link is followed; dropping one can change where another leads, so it runs until none is left. Names are compared folded, and two links whose names fold alike are both refused, as one would hide the other. */
function escapingLinks(links: ReadonlyMap<string, string>): string[] {
  const live = new Map<string, string>();
  const original = new Map<string, string>();
  const escaping: string[] = [];
  for (const [name, target] of links) {
    const key = folded(name);
    const twin = original.get(key);
    if (twin !== undefined) {
      escaping.push(name);
      if (live.delete(key)) escaping.push(twin);
      continue;
    }
    original.set(key, name);
    live.set(key, folded(target));
  }
  for (;;) {
    const bad = [...live].filter(
      ([name, target]) =>
        hasLinkAbove(live, name) || !linkStaysInside(live, posix.dirname(name), target),
    );
    if (bad.length === 0) return escaping;
    for (const [key] of bad) {
      live.delete(key);
      escaping.push(original.get(key) ?? key);
    }
  }
}

interface PendingLink {
  readonly name: string;
  readonly path: string;
  readonly relative: string;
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

// why: whether a link leads out depends on the other links, so it is decided once the whole folder is listed, before a byte is sent.
function keptEntries(entries: readonly PackedEntry[], links: "refuse" | "skip"): PackedEntry[] {
  const targets = new Map<string, string>();
  for (const entry of entries) if (entry.kind === "symlink") targets.set(entry.name, entry.target);
  const escaping = escapingLinks(targets);
  if (escaping[0] !== undefined && links === "refuse") {
    throw new TreeEntryError(escaping[0], "is a link that leads outside the folder");
  }
  return entries.filter((entry) => entry.kind !== "symlink" || !escaping.includes(entry.name));
}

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
    const entries: PackedEntry[] = [];
    const prefix = options.top ? basename(path) : "";
    for await (const entry of this.#folder(path, prefix, options, counted)) entries.push(entry);
    yield* keptEntries(entries, options.links);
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

  // why: a file or a link is kept here, and what is no file is refused, or left out when the caller asked for `skip`; whether a link leads out is decided with the other links.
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
      return { kind: "symlink", name, target: await this.#filesystem.readlink(path) };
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
    const escaping = new Set(
      escapingLinks(new Map(links.map((link) => [link.relative, link.target]))),
    );
    for (const link of links) {
      if (escaping.has(link.relative)) {
        throw new TreeEntryError(link.name, "is a link that leads outside the folder");
      }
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
      await this.#queueLink(entry, path, relative, links);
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

  // why: a link waits for the end of the tar; its target is bounded here, and its key is the normalized path without a leading `/`, so `.//x` and `x` are one name.
  async #queueLink(entry: Entry, path: string, relative: string, links: PendingLink[]) {
    const target = entry.header.linkname ?? "";
    if (Buffer.byteLength(target) > MAX_LINK_TARGET_BYTES) {
      throw new TreeEntryError(entry.header.name, "is a link with a target that is too long");
    }
    await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
    const key = posix.normalize(relative).replace(/^\/+/, "");
    links.push({ name: entry.header.name, path, relative: key, target });
    entry.resume();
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
