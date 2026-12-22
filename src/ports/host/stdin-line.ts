import { read } from "node:fs";
import { isatty } from "node:tty";
import { promisify } from "node:util";

const STDIN = 0;
const NEWLINE = 0x0a;
const EMPTY_PIPE_RETRY_MS = 20;

const readFd = promisify(read);

export interface StdinLine {
  isTerminal(): Promise<boolean>;
  /**
   * why: the first line of stdin with its newline taken and not returned, or at most `maxBytes` bytes of
   * a longer one. It leaves every byte after the newline unread, so a child process that inherits
   * stdin still gets them. The wait for whoever writes stdin is as long as they take: they may be
   * a password manager asking a person.
   */
  read(maxBytes: number): Promise<Uint8Array>;
}

export class NodeStdinLine implements StdinLine {
  // why: `process.stdin.isTTY` would open the stream, which reads ahead and makes the pipe non-blocking for a child.
  async isTerminal(): Promise<boolean> {
    return isatty(STDIN);
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    const line = Buffer.alloc(maxBytes);
    let length = 0;
    // why: one byte at a time, as a shell's `read` does; a pipe cannot be given back what was read past the newline.
    while (length < maxBytes) {
      if ((await readByte(line, length)) === 0 || line[length] === NEWLINE) break;
      length += 1;
    }
    return line.subarray(0, length);
  }
}

async function readByte(into: Buffer, offset: number): Promise<number> {
  for (;;) {
    try {
      return (await readFd(STDIN, into, offset, 1, null)).bytesRead;
    } catch (error: unknown) {
      const { code } = error as NodeJS.ErrnoException;
      // why: Windows reports the end of a pipe as an error.
      if (code === "EOF") return 0;
      // why: a parent may hand over a non-blocking pipe, which answers this while it is empty.
      if (code !== "EAGAIN") throw error;
      await new Promise((resolve) => setTimeout(resolve, EMPTY_PIPE_RETRY_MS));
    }
  }
}

export class FakeStdinLine implements StdinLine {
  /** why: `undefined` is a stdin nobody writes to and nobody closes; an error is what a read fails with. */
  constructor(
    readonly contents: string | Error | undefined,
    readonly terminal = false,
  ) {}

  async isTerminal(): Promise<boolean> {
    return this.terminal;
  }

  async read(maxBytes: number): Promise<Uint8Array> {
    if (this.contents === undefined) return new Promise(() => undefined);
    if (this.contents instanceof Error) throw this.contents;
    const [line = ""] = this.contents.split("\n", 1);
    return Buffer.from(line, "utf8").subarray(0, maxBytes);
  }
}
