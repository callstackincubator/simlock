import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import { FakePublishedListReader } from "../../ports/http/index.js";
import { ANDROID_IMAGE_LIST_URL, PublishedImages } from "./published-images.js";
import {
  archiveEnd,
  archiveUrl,
  gibibyte,
  googleList,
  listedImage,
  publishImage,
} from "./test-published-images.js";

const ESTIMATE = { bytes: 11 * gibibyte, estimated: true };
const ARCHIVE_BYTES = 1_761_582_980;
const never = new AbortController().signal;
const turn = () => new Promise((resolve) => setImmediate(resolve));

function images() {
  const clock = new FakeClock();
  const reader = new FakePublishedListReader();
  const published = new PublishedImages({
    clock,
    hostAbi: "arm64-v8a",
    logger: undefined,
    reader,
  });
  return { clock, published, reader };
}

function withArchive(tail: Buffer) {
  const harness = images();
  harness.reader.lists.set(ANDROID_IMAGE_LIST_URL, { body: googleList([listedImage()]) });
  harness.reader.files.set(archiveUrl(), { tail, totalBytes: ARCHIVE_BYTES });
  return harness.published.installBytes("33", never);
}

// why: which row answers for a level, and what a broken archive end says, has many cases and no other way in than the vendor's own server.
describe("PublishedImages", () => {
  it("adds the archive to what its list of files unpacks to: a file over 4 GiB, a zip64 end, a comment, and a list longer than the first read", async () => {
    const files = [8 * gibibyte, 1_000_000, 0];
    const unpacked = 8 * gibibyte + 1_000_000;
    const many = Array.from({ length: 2_000 }, () => 5_000_000);
    for (const [name, tail, bytes] of [
      ["plain", archiveEnd(ARCHIVE_BYTES, files), unpacked],
      ["zip64", archiveEnd(ARCHIVE_BYTES, files, { zip64: true }), unpacked],
      ["comment", archiveEnd(ARCHIVE_BYTES, files, { comment: "signed" }), unpacked],
      ["long", archiveEnd(ARCHIVE_BYTES, many, { names: 60 }), 2_000 * 5_000_000],
    ] as const) {
      expect(await withArchive(tail), name).toEqual({
        bytes: ARCHIVE_BYTES + bytes,
        estimated: false,
      });
    }
  });

  it("answers the estimate for an archive whose end is cut, inconsistent, or says it unpacks to less than the archive or to too much", async () => {
    const files = [8 * gibibyte];
    const whole = archiveEnd(ARCHIVE_BYTES, files);
    expect((await withArchive(whole)).estimated).toBe(false);
    const zeroed = Buffer.from(whole);
    zeroed.fill(0, 0, 4);
    for (const [name, tail] of [
      ["no end record", Buffer.alloc(100_000)],
      ["cut", whole.subarray(0, -1)],
      ["a file missing", archiveEnd(ARCHIVE_BYTES, files, { entries: 2 })],
      ["not a list of files", zeroed],
      ["a list elsewhere", archiveEnd(ARCHIVE_BYTES - 5, files)],
      ["smaller than the archive", archiveEnd(ARCHIVE_BYTES, [5])],
      ["too much", archiveEnd(ARCHIVE_BYTES, [60 * gibibyte])],
      ["past any number", archiveEnd(ARCHIVE_BYTES, [2 ** 60])],
    ] as const) {
      expect(await withArchive(tail), name).toEqual(ESTIMATE);
    }
  });

  it("leaves out a row whose level, size, licence or file is not as expected, and asks no other host for it", async () => {
    for (const [name, bad] of Object.entries({
      "a level with a command in it": { level: "33;rm -rf ~" },
      "a preview": { level: "33-beta1" },
      "a size of zero": { size: 0 },
      "a size in words": { size: "big" },
      "a size of a terabyte": { size: 1024 ** 4 },
      "an unexpected licence": { licence: "give-us-everything" },
      "another host": { url: "https://evil.example/33.zip" },
      "another folder": { url: "../../33.zip" },
      "an option": { url: "--33.zip" },
    })) {
      const { published, reader } = images();
      publishImage(reader, { abi: "x86_64", archiveBytes: gibibyte, files: [2 * gibibyte] });
      reader.lists.set(ANDROID_IMAGE_LIST_URL, {
        body: googleList([listedImage({ abi: "x86_64" }), listedImage(bad)]),
      });
      expect(await published.installBytes(bad.level ?? "33", never), name).toEqual(ESTIMATE);
      expect(
        reader.requests.map(({ url }) => url),
        name,
      ).toEqual([ANDROID_IMAGE_LIST_URL]);
    }
  });

  it("answers the estimate for a list that is missing, cut off, a web page, or without the level or the host's ABI", async () => {
    const good = googleList([listedImage()]);
    for (const [name, body] of [
      ["cut off", good.slice(0, -30)],
      ["a web page", "<html><body>Sign in to the Wi-Fi</body></html>"],
      ["empty", ""],
      ["no level 33", googleList([listedImage({ level: "34" })])],
      ["no arm64", googleList([listedImage({ abi: "x86_64" })])],
      ["no archive to read", good],
      [undefined, undefined],
    ] as const) {
      const { published, reader } = images();
      if (body !== undefined) reader.lists.set(ANDROID_IMAGE_LIST_URL, { body });
      expect(await published.installBytes("33", never), name ?? "missing").toEqual(ESTIMATE);
    }
  });

  it("answers the estimate after 10 seconds for a silent server", async () => {
    const { clock, published, reader } = images();
    reader.lists.set(ANDROID_IMAGE_LIST_URL, "silent");
    const reading = published.installBytes("33", never);

    clock.advance(10_000);
    await turn();

    expect(await reading).toEqual(ESTIMATE);
  });
});
