import type { Clock } from "../../../../ports/clock/index.js";
import type { PublishedListReader } from "../../../../ports/http/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import {
  bytesOrEstimate,
  type ComponentBytes,
  isPlausibleSize,
  LIST_READ_TIMEOUT_MS,
  PublishedList,
} from "../../../published-list.js";
import { unpackedBytes } from "./archive-size.js";

// why: `google_apis` is the tag an install of an API level fetches (`SystemImages.installComponent`).
const FOLDER_URL = "https://dl.google.com/android/repository/sys-img/google_apis/";
export const ANDROID_IMAGE_LIST_URL = `${FOLDER_URL}sys-img2-3.xml`;

// why: the largest need measured on 2026-12-23 (Android 37.2: 10.4 GiB, the image and its archive), rounded up.
const ANDROID_IMAGE_ESTIMATE_BYTES = 11 * 1024 ** 3;

const PACKAGE =
  /^system-images;android-(\d{1,3}(?:\.\d{1,2})?(?:-ext\d{1,3})?);google_apis;(arm64-v8a|armeabi-v7a|x86|x86_64)$/;
const LICENCE = /^android-sdk(?:-[a-z]{1,20}){0,4}-license$/;
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.zip$/;

interface PublishedImage {
  readonly level: string;
  readonly abi: string;
  readonly archiveBytes: number;
  readonly archiveUrl: string;
}

export interface PublishedImagesOptions {
  readonly clock: Clock;
  readonly hostAbi: string;
  readonly logger: Logger | undefined;
  /** why: with none given nothing is read and every size is the estimate. */
  readonly reader: PublishedListReader | undefined;
}

/** why: the part of the emulator backend (ADR 0063) that reads what Google publishes about its system images (ADR 0148). */
export class PublishedImages {
  readonly #list: PublishedList<readonly PublishedImage[]> | undefined;

  constructor(private readonly options: PublishedImagesOptions) {
    const { clock, reader } = options;
    if (reader === undefined) return;
    this.#list = new PublishedList({
      clock,
      parse: async (body) => publishedImages(Buffer.from(body).toString("utf8")),
      reader,
      url: ANDROID_IMAGE_LIST_URL,
    });
  }

  installBytes(level: string, signal: AbortSignal): Promise<ComponentBytes> {
    return bytesOrEstimate({
      clock: this.options.clock,
      component: `android ${level}`,
      estimateBytes: ANDROID_IMAGE_ESTIMATE_BYTES,
      logger: this.options.logger,
      read: (bounded) => this.#listedBytes(level, bounded),
      signal,
    });
  }

  async #listedBytes(level: string, signal: AbortSignal): Promise<number | undefined> {
    const { hostAbi, reader } = this.options;
    if (this.#list === undefined || reader === undefined) return undefined;
    const image = (await this.#list.rows(signal))
      .filter((candidate) => candidate.level === level && candidate.abi === hostAbi)
      .toSorted((left, right) => right.archiveBytes - left.archiveBytes)[0];
    if (image === undefined) return undefined;
    const { archiveBytes, archiveUrl } = image;
    const imageBytes = await unpackedBytes(archiveBytes, (start, end) =>
      reader.readRange({
        end,
        signal,
        start,
        timeoutMs: LIST_READ_TIMEOUT_MS,
        totalBytes: archiveBytes,
        url: archiveUrl,
      }),
    );
    if (!isPlausibleSize(imageBytes, 0) || imageBytes < archiveBytes) {
      throw new Error("The archive says it unpacks to less than its own size, or to too much");
    }
    // why: `sdkmanager` keeps the archive in the SDK folder while it unpacks it, so both are counted.
    return archiveBytes + imageBytes;
  }
}

/** why: ADR 0148 §4: every row is a claim, and one that is not exactly as expected is left out. Each field is matched in full, so the text of the list reaches no command and no other host. */
function publishedImages(xml: string): readonly PublishedImage[] {
  if (!xml.trimEnd().endsWith("</sys-img:sdk-sys-img>")) {
    throw new Error("Google's list is not a whole list of system images");
  }
  const images = xml
    .split("<remotePackage ")
    .slice(1)
    .map(publishedImage)
    .filter((image) => image !== undefined);
  if (images.length === 0) throw new Error("Google's list holds no system image Simlock can read");
  return images;
}

function publishedImage(row: string): PublishedImage | undefined {
  const named = PACKAGE.exec(only(row, /^path="([^"]*)"/g) ?? "");
  const licence = only(row, /<uses-license ref="([^"]*)"/g);
  const archive = onlyBetween(row, "<complete>", "</complete>");
  if (named === null || archive === undefined || !LICENCE.test(licence ?? "")) return undefined;
  const [, level, abi] = named;
  const download = publishedArchive(archive);
  if (level === undefined || abi === undefined || download === undefined) return undefined;
  return { ...download, abi, level };
}

function publishedArchive(
  archive: string,
): Pick<PublishedImage, "archiveBytes" | "archiveUrl"> | undefined {
  const archiveBytes = Number(only(archive, /<size>(\d{1,15})<\/size>/g));
  const file = only(archive, /<url>([^<]*)<\/url>/g);
  if (file === undefined || !FILE_NAME.test(file)) return undefined;
  if (!isPlausibleSize(archiveBytes, 0.05)) return undefined;
  return { archiveBytes, archiveUrl: `${FOLDER_URL}${file}` };
}

/** why: not an expression: one that spans lines looks for the end tag again from every start tag, which takes minutes on a hostile list and holds up the whole daemon. */
function onlyBetween(text: string, open: string, close: string): string | undefined {
  const start = text.indexOf(open);
  if (start === -1 || text.includes(open, start + open.length)) return undefined;
  const end = text.indexOf(close, start);
  return end === -1 ? undefined : text.slice(start + open.length, end);
}

/** why: a row that says a thing twice is not one Simlock can judge. Every pattern given here stops at a `"` or a `<`, so none reads the text more than once. */
function only(text: string, pattern: RegExp): string | undefined {
  const [first, ...more] = text.matchAll(pattern);
  return more.length === 0 ? first?.[1] : undefined;
}
