// why: tests build the tars a caller sends without the package the port loads, so a test of the port's reading does not use the port's own writer.
export interface TarFixtureEntry {
  readonly name: string;
  readonly type?: "file" | "directory" | "symlink" | "hardlink" | "fifo" | "device" | "global";
  /** why: Android's `tar` writes a long name as a GNU `././@LongLink` entry, not a pax record. */
  readonly gnu?: boolean;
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

const TYPEFLAG = {
  device: "3",
  directory: "5",
  fifo: "6",
  file: "0",
  global: "g",
  hardlink: "1",
  symlink: "2",
} as const;

function gnuLongName(name: string): Buffer[] {
  const body = Buffer.from(`${name}\0`);
  return [
    header("././@LongLink", "L", body.length, 0o644, ""),
    body,
    Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK),
  ];
}

function paxHeader(path: string, flag = "x", key = "path"): Buffer[] {
  const record = (() => {
    const text = ` ${key}=${path}\n`;
    let length = Buffer.byteLength(text) + 1;
    while (String(length).length + Buffer.byteLength(text) !== length) {
      length = String(length).length + Buffer.byteLength(text);
    }
    return Buffer.from(`${String(length)}${text}`);
  })();
  return [
    header("PaxHeader", flag, record.length, 0o644, ""),
    record,
    Buffer.alloc((BLOCK - (record.length % BLOCK)) % BLOCK),
  ];
}

function nameRecords(entry: TarFixtureEntry): Buffer[] {
  // why: a name over 100 bytes goes in a pax `path` record, as macOS's `tar` writes it, or a GNU long name, as Android's does.
  if (Buffer.byteLength(entry.name) <= 100) return [];
  return entry.gnu === true ? gnuLongName(entry.name) : paxHeader(entry.name);
}

// why: a link target over 100 bytes goes in a pax `linkpath` record, as macOS's `tar` writes it.
function linkRecords(entry: TarFixtureEntry): Buffer[] {
  const target = entry.linkname ?? "";
  return Buffer.byteLength(target) > 100 ? paxHeader(target, "x", "linkpath") : [];
}

function storedLink(entry: TarFixtureEntry): string {
  const target = entry.linkname ?? "";
  return Buffer.byteLength(target) > 100 ? "long-link" : target;
}

function bodyBlocks(body: Buffer): Buffer[] {
  return body.length === 0 ? [] : [body, Buffer.alloc((BLOCK - (body.length % BLOCK)) % BLOCK)];
}

function entryBlocks(entry: TarFixtureEntry): Buffer[] {
  const type = entry.type ?? "file";
  // why: a pax global header carries no entry of its own; macOS's `tar` writes one first when asked for pax.
  if (type === "global") return paxHeader(entry.name, "g", "comment");
  const isFile = type === "file";
  const body = Buffer.from(isFile ? (entry.content ?? "") : "", "utf8");
  const stored = nameRecords(entry).length > 0 ? "long-name" : entry.name;
  return [
    ...nameRecords(entry),
    ...linkRecords(entry),
    header(
      stored,
      TYPEFLAG[type],
      body.length,
      entry.mode ?? (isFile ? 0o644 : 0o755),
      storedLink(entry),
    ),
    ...bodyBlocks(body),
  ];
}

/** why: a ustar archive of the entries, longer names as pax records. */
export function tarOf(entries: readonly TarFixtureEntry[]): Uint8Array<ArrayBuffer> {
  const joined = Buffer.concat([...entries.flatMap(entryBlocks), Buffer.alloc(BLOCK * 2)]);
  return new Uint8Array(
    joined.buffer.slice(joined.byteOffset, joined.byteOffset + joined.length) as ArrayBuffer,
  );
}
