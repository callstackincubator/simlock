import type { Clock } from "../../../../ports/clock/index.js";
import type { PublishedListReader } from "../../../../ports/http/index.js";
import type { Logger } from "../../../../ports/logging/index.js";
import {
  bytesOrEstimate,
  type ComponentBytes,
  isPlausibleSize,
  LIST_READ_TIMEOUT_MS,
  MAX_OFFERED,
  PublishedList,
  withinReadTime,
} from "../../../published-list.js";
import { errorMessage } from "../../../../shared/error-message/index.js";
import { type ReadRange, unpackedBytes } from "./archive-size.js";

// why: `google_apis` is the tag an install of an API level fetches (`SystemImages.installComponent`).
const FOLDER_URL = "https://dl.google.com/android/repository/sys-img/google_apis/";
export const ANDROID_IMAGE_LIST_URL = `${FOLDER_URL}sys-img2-3.xml`;

// why: the largest need measured on 2026-12-23 (Android 37.2: 10.4 GiB, the image and its archive), rounded up.
export const ANDROID_IMAGE_ESTIMATE_BYTES = 11 * 1024 ** 3;

// why: ADR 0148 lets a list be read without consent to downloads because that is under 1 MB. Apple's and Google's lists were 0.86 MB together on 2026-12-23, so the ends of all archives share what is left; those for one CPU took 0.08 MB.
const ARCHIVE_ENDS_MAX_BYTES = 128 * 1024;
// why: about 20 levels are offered, each with an archive to read; eight at a time answer in a second or two.
const ARCHIVES_AT_ONCE = 8;
const API_LEVEL = /^\d+(?:\.\d+)?$/;
const ORDER = new Intl.Collator("en", { numeric: true });

const PACKAGE =
  /^system-images;android-(\d{1,3}(?:\.\d{1,2})?(?:-ext\d{1,3})?);google_apis;(arm64-v8a|armeabi-v7a|x86|x86_64)$/;
const LICENCE = /^android-sdk(?:-[a-z]{1,20}){0,4}-license$/;
const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.zip$/;

export interface PublishedImage {
  readonly level: string;
  /** why: the SDK license an install of the image needs accepted. */
  readonly licence: string;
  /** why: on Google's stable channel, under no preview's code name. */
  readonly stable: boolean;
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
  /** why: an archive never changes under its row, so what it needs is read once for as long as the list is kept. */
  readonly #needs = new WeakMap<PublishedImage, number>();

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

  /** why: the released API levels an install could fetch for this CPU, newest first. An extension level (`36-ext19`) is no API level. Rejects when the list cannot be read. */
  async releases(signal: AbortSignal): Promise<readonly PublishedImage[]> {
    const { clock } = this.options;
    const list = this.#list;
    if (list === undefined) throw new Error("this worker reads no published list");
    const rows = await withinReadTime({ clock, read: (bounded) => list.rows(bounded), signal });
    return [...this.#byLevel(rows).values()]
      .filter(({ level, stable }) => stable && API_LEVEL.test(level))
      .toSorted((left, right) => ORDER.compare(right.level, left.level))
      .slice(0, MAX_OFFERED);
  }

  /** why: the one image of each level that is listed and sized: a released one, which is what an install fetches, before any other, and of two the larger. */
  #byLevel(rows: readonly PublishedImage[]): ReadonlyMap<string, PublishedImage> {
    // why: one pass, because a list of 5 MiB can hold thousands of levels, and a search of the rows for each would hold up the whole daemon.
    const byLevel = new Map<string, PublishedImage>();
    for (const image of rows) {
      if (image.abi !== this.options.hostAbi) continue;
      const other = byLevel.get(image.level);
      if (other === undefined || isBetter(image, other)) byLevel.set(image.level, image);
    }
    return byLevel;
  }

  /** why: what an install of each image needs, in their order. All reads together end after 10 seconds, and take at most 128 KiB; an image not read by then has the estimate. */
  async installSizes(
    images: readonly PublishedImage[],
    signal: AbortSignal,
  ): Promise<readonly ComponentBytes[]> {
    const { clock, logger } = this.options;
    const waiting = [...images];
    const left = { bytes: ARCHIVE_ENDS_MAX_BYTES };
    const readNext = async (bounded: AbortSignal): Promise<void> => {
      for (let image = waiting.shift(); image !== undefined; image = waiting.shift()) {
        if (bounded.aborted) return;
        await this.#neededBytes(image, bounded, left).catch((error: unknown) => {
          logger?.warn("The size of a component could not be read; it is an estimate", {
            component: `android ${image?.level ?? ""}`,
            reason: errorMessage(error),
          });
        });
      }
    };
    await withinReadTime({
      clock,
      read: (bounded) =>
        Promise.all(Array.from({ length: ARCHIVES_AT_ONCE }, () => readNext(bounded))),
      signal,
    }).catch((error: unknown) => {
      logger?.warn("Not every component's size could be read in time", {
        reason: errorMessage(error),
      });
    });
    return images.map((image) => {
      const bytes = this.#needs.get(image);
      return bytes === undefined
        ? { bytes: ANDROID_IMAGE_ESTIMATE_BYTES, estimated: true }
        : { bytes, estimated: false };
    });
  }

  async #listedBytes(level: string, signal: AbortSignal): Promise<number | undefined> {
    if (this.#list === undefined) return undefined;
    const image = this.#byLevel(await this.#list.rows(signal)).get(level);
    return image === undefined ? undefined : this.#neededBytes(image, signal);
  }

  /** why: `left` is what one listing may still read of the archives, shared by all of them. */
  async #neededBytes(
    image: PublishedImage,
    signal: AbortSignal,
    left?: { bytes: number },
  ): Promise<number> {
    const { reader } = this.options;
    const known = this.#needs.get(image);
    if (known !== undefined) return known;
    if (reader === undefined) throw new Error("this worker reads no published list");
    const { archiveBytes, archiveUrl } = image;
    const readRange: ReadRange = async (start, end) => {
      if (left !== undefined) {
        if (end - start > left.bytes) throw new Error("The archives' ends are too long together");
        left.bytes -= end - start;
      }
      return reader.readRange({
        end,
        signal,
        start,
        timeoutMs: LIST_READ_TIMEOUT_MS,
        totalBytes: archiveBytes,
        url: archiveUrl,
      });
    };
    const imageBytes = await unpackedBytes(archiveBytes, readRange);
    if (!isPlausibleSize(imageBytes, 0) || imageBytes < archiveBytes) {
      throw new Error("The archive says it unpacks to less than its own size, or to too much");
    }
    // why: `sdkmanager` keeps the archive in the SDK folder while it unpacks it, so both are counted.
    this.#needs.set(image, archiveBytes + imageBytes);
    return archiveBytes + imageBytes;
  }
}

function isBetter(image: PublishedImage, other: PublishedImage): boolean {
  return image.stable === other.stable ? image.archiveBytes > other.archiveBytes : image.stable;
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
  const [, level, abi] = PACKAGE.exec(only(row, /^path="([^"]*)"/g) ?? "") ?? [];
  const licence = only(row, /<uses-license ref="([^"]*)"/g) ?? "";
  const download = publishedArchive(row);
  if (level === undefined || abi === undefined || download === undefined) return undefined;
  if (!LICENCE.test(licence)) return undefined;
  return { ...download, abi, level, licence, stable: isStable(row) };
}

function isStable(row: string): boolean {
  return only(row, /<channelRef ref="([^"]*)"/g) === "channel-0" && !row.includes("<codename>");
}

function publishedArchive(
  row: string,
): Pick<PublishedImage, "archiveBytes" | "archiveUrl"> | undefined {
  const archive = onlyBetween(row, "<complete>", "</complete>") ?? "";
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
