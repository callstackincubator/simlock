import { describe, expect, it } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { FakePublishedListReader } from "../../../../ports/http/index.js";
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
    const zip64Length = (length: number): Buffer => {
      const tail = Buffer.from(whole);
      tail.writeUInt16LE(length, 46 + 10 + 2);
      return tail;
    };
    for (const [name, tail] of [
      ["no end record", Buffer.alloc(100_000)],
      ["cut", whole.subarray(0, -1)],
      ["a file missing", archiveEnd(ARCHIVE_BYTES, files, { entries: 2 })],
      ["not a list of files", zeroed],
      ["an empty zip64 field", zip64Length(0)],
      ["a zip64 field past its header", zip64Length(9)],
      ["a list elsewhere", archiveEnd(ARCHIVE_BYTES - 5, files)],
      ["smaller than the archive", archiveEnd(ARCHIVE_BYTES, [5])],
      ["too much", archiveEnd(ARCHIVE_BYTES, [60 * gibibyte])],
      ["past any number", archiveEnd(ARCHIVE_BYTES, [2 ** 60])],
    ] as const) {
      expect(await withArchive(tail), name).toEqual(ESTIMATE);
    }
  });

  it("answers the estimate for an archive whose list of files has another length than its end says, or is longer than 5 MiB", async () => {
    const wrongLength = archiveEnd(ARCHIVE_BYTES, [8 * gibibyte]);
    wrongLength.writeUInt32LE(5, wrongLength.length - 10);
    expect(await withArchive(wrongLength)).toEqual(ESTIMATE);

    const longNames = { names: 60_000 };
    const files = (count: number) => Array.from({ length: count }, () => 100_000_000);
    const under = await withArchive(archiveEnd(ARCHIVE_BYTES, files(87), longNames));
    expect(under.estimated).toBe(false);
    expect(await withArchive(archiveEnd(ARCHIVE_BYTES, files(88), longNames))).toEqual(ESTIMATE);
  });

  it("lists the released API levels for its CPU, newest first by number, and no preview, code name, extension level or other channel", async () => {
    const { published, reader } = images();
    reader.lists.set(ANDROID_IMAGE_LIST_URL, {
      body: googleList(
        [
          { level: "9" },
          { level: "36.1" },
          { level: "37.0" },
          { level: "36" },
          { level: "36-ext19" },
          { channel: "channel-2", level: "38" },
          { codename: "CinnamonBun", level: "39" },
          { abi: "x86_64", level: "40" },
        ].map(listedImage),
      ),
    });

    expect((await published.releases(never)).map(({ level }) => level)).toEqual([
      "37.0",
      "36.1",
      "36",
      "9",
    ]);
  });

  it("lists the 100 newest of more levels, each once with its larger archive, wherever its rows stand", async () => {
    const { published, reader } = images();
    const levels = Array.from({ length: 101 }, (_, index) => String(index + 100));
    reader.lists.set(ANDROID_IMAGE_LIST_URL, {
      body: googleList([
        listedImage({ size: gibibyte, level: "200" }),
        listedImage({ size: 2 * gibibyte, level: "200" }),
        ...levels.map((level) => listedImage({ size: gibibyte, level })),
      ]),
    });

    const releases = await published.releases(never);

    expect(releases.map(({ level }) => level)).toEqual(levels.slice(1).toReversed());
    expect(releases[0]?.archiveBytes).toBe(2 * gibibyte);
  });

  it("gives a level the same size in the list as before its install, that of the released image beside a larger preview", async () => {
    const { published, reader } = images();
    reader.lists.set(ANDROID_IMAGE_LIST_URL, {
      body: googleList([
        listedImage({ channel: "channel-2", size: 5 * gibibyte, url: "preview.zip" }),
        listedImage({ size: gibibyte }),
      ]),
    });
    reader.files.set(archiveUrl(), {
      tail: archiveEnd(gibibyte, [2 * gibibyte]),
      totalBytes: gibibyte,
    });

    const [listed] = await published.installSizes(await published.releases(never), never);

    expect(listed).toEqual({ bytes: 3 * gibibyte, estimated: false });
    const fresh = new PublishedImages({
      clock: new FakeClock(),
      hostAbi: "arm64-v8a",
      logger: undefined,
      reader,
    });
    expect(await fresh.installBytes("33", never)).toEqual(listed);
  });

  it("reads at most 128 KiB of all archives for one list, the newest first, and has the estimate for the rest", async () => {
    const { published, reader } = images();
    const levels = Array.from({ length: 40 }, (_, index) => String(index + 100));
    for (const level of levels) {
      publishImage(reader, { archiveBytes: gibibyte, files: [2 * gibibyte], level });
    }

    const sizes = await published.installSizes(await published.releases(never), never);

    const read = reader.requests.flatMap(({ range }) => {
      const [start, end] = (range ?? "").split("-").map(Number);
      return start === undefined || end === undefined ? [] : [end - start];
    });
    expect(read.reduce((sum, bytes) => sum + bytes, 0)).toBe(128 * 1024);
    expect(sizes.map(({ estimated }) => estimated)).toEqual(levels.map((_, index) => index >= 32));
  });

  it("sizes each image, with the estimate for one whose archive cannot be read, and reads an archive once for as long as the list is kept", async () => {
    const { published, reader } = images();
    for (const level of ["34", "35"]) {
      publishImage(reader, { archiveBytes: gibibyte, files: [2 * gibibyte], level });
    }
    reader.files.delete(archiveUrl("arm64-v8a", "35"));
    const releases = await published.releases(never);

    const sizes = [ESTIMATE, { bytes: 3 * gibibyte, estimated: false }];
    expect(await published.installSizes(releases, never)).toEqual(sizes);
    const read = reader.requests.length;
    expect(await published.installSizes(await published.releases(never), never)).toEqual(sizes);
    expect(
      reader.requests
        .slice(read)
        .filter(({ range }) => range !== undefined)
        .map(({ url }) => url),
    ).toEqual([archiveUrl("arm64-v8a", "35")]);
  });

  it("answers the sizes it has after ten seconds, and the estimate for an archive still being read", async () => {
    const { clock, published, reader } = images();
    for (const level of ["34", "35"]) {
      publishImage(reader, { archiveBytes: gibibyte, files: [2 * gibibyte], level });
    }
    const releases = await published.releases(never);
    const readRange = reader.readRange.bind(reader);
    reader.readRange = (request) =>
      request.url.includes("-35_") ? new Promise(() => undefined) : readRange(request);

    const sizes = published.installSizes(releases, never);
    await turn();
    clock.advance(10_000);

    expect(await sizes).toEqual([ESTIMATE, { bytes: 3 * gibibyte, estimated: false }]);
  });

  it("answers the estimate for a list over 5 MiB, and reads one just under it", async () => {
    for (const [length, estimated] of [
      [5 * 1024 ** 2, false],
      [5 * 1024 ** 2 + 1, true],
    ] as const) {
      const { published, reader } = images();
      publishImage(reader, { archiveBytes: gibibyte, files: [2 * gibibyte] });
      const list = reader.lists.get(ANDROID_IMAGE_LIST_URL);
      if (list === undefined || list === "silent") throw new Error("no list was published");
      reader.lists.set(ANDROID_IMAGE_LIST_URL, { body: list.body.padEnd(length) });

      expect((await published.installBytes("33", never)).estimated).toBe(estimated);
    }
  });

  it("reads a list that repeats the start of any part of a row a hundred thousand times once, not once for each", async () => {
    for (const start of [
      "<complete>",
      "<complete><url>",
      "<complete><size>1",
      '<uses-license ref="',
      'path="',
      "<remotePackage ",
    ]) {
      const { published, reader } = images();
      const row = `<remotePackage path="system-images;android-33;google_apis;arm64-v8a">`;
      reader.lists.set(ANDROID_IMAGE_LIST_URL, {
        body: googleList([row + start.repeat(100_000)]),
      });
      expect(await published.installBytes("33", never), start).toEqual(ESTIMATE);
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
