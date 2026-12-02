// why: tests build the tars a caller sends without the package the port loads, so a test of the port's reading does not use the port's own writer.
export interface TarFixtureEntry {
  readonly name: string;
  readonly type?: "file" | "directory" | "symlink";
  readonly content?: string;
  readonly mode?: number;
  readonly linkname?: string;
}

const BLOCK = 512;

function field(header: Buffer, offset: number, length: number, value: string): void {
  header.write(value, offset, length, "utf8");
}

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function header(
  name: string,
  typeflag: string,
  size: number,
  mode: number,
  linkname: string,
): Buffer {
  const block = Buffer.alloc(BLOCK);
  field(block, 0, 100, name);
  field(block, 100, 8, octal(mode, 8));
  field(block, 108, 8, octal(0, 8));
  field(block, 116, 8, octal(0, 8));
  field(block, 124, 12, octal(size, 12));
  field(block, 136, 12, octal(0, 12));
  block.fill(0x20, 148, 156);
  field(block, 156, 1, typeflag);
  field(block, 157, 100, linkname);
  field(block, 257, 6, "ustar\0");
  field(block, 263, 2, "00");
  const sum = block.reduce((total, byte) => total + byte, 0);
  field(block, 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  return block;
}

/** why: a ustar archive of the entries, names up to 100 bytes, which is all the tests' rows need. */
export function tarOf(entries: readonly TarFixtureEntry[]): Uint8Array<ArrayBuffer> {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const type = entry.type ?? "file";
    const body = Buffer.from(type === "file" ? (entry.content ?? "") : "", "utf8");
    const typeflag = type === "file" ? "0" : type === "directory" ? "5" : "2";
    const mode = entry.mode ?? (type === "file" ? 0o644 : 0o755);
    parts.push(header(entry.name, typeflag, body.length, mode, entry.linkname ?? ""));
    if (body.length > 0) {
      parts.push(body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK));
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  const joined = Buffer.concat(parts);
  return new Uint8Array(
    joined.buffer.slice(joined.byteOffset, joined.byteOffset + joined.length) as ArrayBuffer,
  );
}
