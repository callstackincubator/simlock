import { basename, dirname, join, posix } from "node:path";
import { Readable } from "node:stream";

import type { Filesystem } from "./filesystem.js";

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
function checkLink(name: string, folder: string, linkname: string): void {
  const target = posix.normalize(posix.join(folder, linkname));
  if (linkname.startsWith("/") || target === ".." || target.startsWith("../")) {
    throw new TreeEntryError(name, "is a link that leads outside the folder");
  }
}

/** why: `tar-stream` loads on the first call, so a command that never moves a folder never loads it. */
export class NodeTreeArchive implements TreeArchive {
  readonly #filesystem: Filesystem;

  constructor(filesystem: Filesystem) {
    this.#filesystem = filesystem;
  }

  async check(_path: string, _links: "refuse" | "skip"): Promise<void> {}

  pack(_path: string, _options: PackOptions): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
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
      throw new TreeFormatError(error instanceof Error ? error.message : String(error));
    }
  }

  async #writeEntries(
    root: string,
    extractor: ReturnType<Awaited<typeof import("tar-stream")>["extract"]>,
    parsing: Set<unknown>,
  ): Promise<UnpackResult> {
    let size = 0;
    // why: links are made after every file, so a link never redirects a file that comes later in the tar.
    const links: { readonly name: string; readonly path: string; readonly target: string }[] = [];
    for await (const entry of extractor) {
      entry.on("error", (error) => parsing.add(error));
      checkEntry(entry.header.name, entry.header.type);
      const relative = entry.header.name.replace(/^(\.\/)+/, "");
      // why: `tar` on macOS adds `./` as the top entry and `._name` files of resource metadata; neither is part of the folder.
      if (relative === "" || relative === "." || basename(relative).startsWith("._")) {
        entry.resume();
        continue;
      }
      const path = join(root, relative);
      if (entry.header.type === "symlink") {
        const target = entry.header.linkname ?? "";
        checkLink(entry.header.name, dirname(relative), target);
        await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
        links.push({ name: entry.header.name, path, target });
        entry.resume();
        continue;
      }
      if (entry.header.type === "directory") {
        await this.#filesystem.mkdirp(path, { mode: 0o755 });
        entry.resume();
        continue;
      }
      await this.#filesystem.mkdirp(dirname(path), { mode: 0o755 });
      const executable = ((entry.header.mode ?? 0) & EXECUTABLE) !== 0;
      size += await this.#filesystem.writeFileStream(path, bodyOf(entry), {
        mode: executable ? 0o755 : 0o644,
      });
    }
    for (const link of links) await this.#link(link);
    return { size };
  }

  async #link(link: { readonly name: string; readonly path: string; readonly target: string }) {
    try {
      await this.#filesystem.rm(link.path);
      await this.#filesystem.symlink(link.target, link.path);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      throw new TreeEntryError(link.name, "is a link, which this machine cannot store");
    }
  }
}
