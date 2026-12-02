import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";

import type { Filesystem } from "./filesystem.js";

export interface UnpackOptions {
  readonly links: "refuse" | "skip";
  readonly strip: 0 | 1;
}

export interface UnpackResult {
  /** why: the sum of the written files' sizes. */
  readonly size: number;
}

/** why: one port reads and writes a folder as a tar stream, so one set of entry rules holds on every OS. */
export interface TreeArchive {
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

/** why: `tar-stream` loads on the first call, so a command that never moves a folder never loads it. */
export class NodeTreeArchive implements TreeArchive {
  readonly #filesystem: Filesystem;

  constructor(filesystem: Filesystem) {
    this.#filesystem = filesystem;
  }

  async unpack(
    root: string,
    stream: ReadableStream<Uint8Array>,
    _options: UnpackOptions,
  ): Promise<UnpackResult> {
    const { extract } = await import("tar-stream");
    const extractor = extract();
    const source = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]);
    source.on("error", (error) => extractor.destroy(error));
    source.pipe(extractor);
    let size = 0;
    for await (const entry of extractor) {
      const relative = entry.header.name.replace(/^(\.\/)+/, "");
      // why: `tar` on macOS adds `./` as the top entry and `._name` files of resource metadata; neither is part of the folder.
      if (relative === "" || relative === "." || basename(relative).startsWith("._")) {
        entry.resume();
        continue;
      }
      const path = join(root, relative);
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
    return { size };
  }
}
