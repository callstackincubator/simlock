import type { FakePublishedListReader } from "../../../../ports/http/index.js";
import { ANDROID_IMAGE_LIST_URL } from "./published-images.js";

export const gibibyte = 1024 ** 3;

export interface ListedImage {
  readonly abi?: string;
  readonly channel?: string;
  readonly codename?: string;
  readonly level?: string;
  readonly licence?: string;
  readonly size?: number | string;
  readonly url?: string;
}

/** why: one package of Google's list, in the shape the real one had on 2026-12-23. */
export function listedImage(image: ListedImage = {}): string {
  const { abi = "arm64-v8a", level = "33", licence = "android-sdk-arm-dbt-license" } = image;
  return `  <remotePackage path="system-images;android-${level};google_apis;${abi}">
    <type-details xsi:type="sys-img:sysImgDetailsType">
      <api-level>33</api-level>${image.codename === undefined ? "" : `\n      <codename>${image.codename}</codename>`}
      <tag><id>google_apis</id><display>Google APIs</display></tag>
      <abi>${abi}</abi>
    </type-details>
    <revision><major>17</major></revision>
    <uses-license ref="${licence}"/>
    <channelRef ref="${image.channel ?? "channel-0"}"/>
    <archives>
      <archive>
        <complete>
          <size>${String(image.size ?? 1_761_582_980)}</size>
          <checksum type="sha1">47516ccb88230c42965940a929f51053562ee351</checksum>
          <url>${image.url ?? `${abi}-${level}_r17.zip`}</url>
        </complete>
      </archive>
    </archives>
  </remotePackage>
`;
}

export function googleList(rows: readonly string[]): string {
  return `<?xml version="1.0" ?>\n<sys-img:sdk-sys-img>\n${rows.join("")}</sys-img:sdk-sys-img>\n`;
}

/** why: the whole list at once, for a test that gives rows and no archives. */
export function publishList(reader: FakePublishedListReader, rows: readonly string[]): void {
  reader.lists.set(ANDROID_IMAGE_LIST_URL, { body: googleList(rows) });
}

/** why: puts one image in the list beside those already there, and the end of its archive where the list says it is. */
export function publishImage(
  reader: FakePublishedListReader,
  image: {
    readonly abi?: string;
    readonly archiveBytes: number;
    readonly files: readonly number[];
    readonly level?: string;
  },
): void {
  const { abi = "arm64-v8a", archiveBytes, files, level = "33" } = image;
  const listed = reader.lists.get(ANDROID_IMAGE_LIST_URL);
  const row = listedImage({ abi, level, size: archiveBytes });
  reader.lists.set(ANDROID_IMAGE_LIST_URL, {
    body:
      listed === undefined || listed === "silent"
        ? googleList([row])
        : listed.body.replace("</sys-img:sdk-sys-img>", `${row}</sys-img:sdk-sys-img>`),
  });
  reader.files.set(archiveUrl(abi, level), {
    tail: archiveEnd(archiveBytes, files),
    totalBytes: archiveBytes,
  });
}

export function archiveUrl(abi = "arm64-v8a", level = "33"): string {
  return `https://dl.google.com/android/repository/sys-img/google_apis/${abi}-${level}_r17.zip`;
}

/** why: the list of files and the end record of a zip of `archiveBytes`; a file of 4 GiB or more, and `zip64`, are written the wide way, as `sdkmanager`'s archives are. */
export function archiveEnd(
  archiveBytes: number,
  files: readonly number[],
  options: {
    readonly comment?: string;
    readonly entries?: number;
    readonly names?: number;
    readonly zip64?: boolean;
  } = {},
): Buffer {
  const comment = Buffer.from(options.comment ?? "");
  const entries = options.entries ?? files.length;
  const directory = Buffer.concat(files.map((bytes) => fileHeader(bytes, options.names ?? 10)));
  const wideEnd = options.zip64 === true ? 76 : 0;
  const end = Buffer.alloc(22);
  const start = archiveBytes - comment.length - end.length - wideEnd - directory.length;
  const narrow = options.zip64 !== true;
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(narrow ? entries : 0xffff, 10);
  end.writeUInt32LE(narrow ? directory.length : 0xffffffff, 12);
  end.writeUInt32LE(narrow ? start : 0xffffffff, 16);
  end.writeUInt16LE(comment.length, 20);
  if (narrow) return Buffer.concat([directory, end, comment]);
  const wide = Buffer.alloc(wideEnd);
  wide.writeUInt32LE(0x06064b50, 0);
  wide.writeBigUInt64LE(BigInt(entries), 32);
  wide.writeBigUInt64LE(BigInt(directory.length), 40);
  wide.writeBigUInt64LE(BigInt(start), 48);
  wide.writeUInt32LE(0x07064b50, 56);
  wide.writeBigUInt64LE(BigInt(start + directory.length), 64);
  return Buffer.concat([directory, wide, end, comment]);
}

function fileHeader(bytes: number, nameLength: number): Buffer {
  const wide = bytes >= 0xffffffff;
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt32LE(wide ? 0xffffffff : bytes, 24);
  header.writeUInt16LE(nameLength, 28);
  header.writeUInt16LE(wide ? 12 : 0, 30);
  const extra = Buffer.alloc(wide ? 12 : 0);
  if (wide) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(bytes), 4);
  }
  return Buffer.concat([header, Buffer.alloc(nameLength, "a"), extra]);
}
