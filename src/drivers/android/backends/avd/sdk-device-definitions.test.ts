import { describe, expect, it, vi } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";

import { SdkDeviceDefinitions } from "./sdk-device-definitions.js";
import { ANDROID_SDK_ROOT as sdk, deviceDefinitionsJar, writeFileBytes } from "../../testing.js";

const cmdlineTools = `${sdk}/cmdline-tools/latest`;
const avdmanager = `${cmdlineTools}/bin/avdmanager`;
const coreJar = `${cmdlineTools}/lib/sdklib/sdklib.core.jar`;
const toolsJar = `${cmdlineTools}/lib/sdklib/tools.sdklib.jar`;
const limits = { definitionBytes: 1000, jarBytes: 4096, timeoutMs: 1_000 };

const device = (id: string, deprecated = false) =>
  `<d:device deprecated="${deprecated}"><d:name>${id} name</d:name><d:id>${id}</d:id></d:device>`;
const validJar = deviceDefinitionsJar({ "nexus.xml": device("pixel_5", true) });
const expected = new Map([["pixel_5", true]]);

/** why: a stored entry whose bytes no longer match its CRC-32, while its XML still parses. */
function crcBrokenJar(): Buffer {
  const jar = deviceDefinitionsJar({ "nexus.xml": device("pixel_7", true) }, ["nexus.xml"]);
  const at = jar.indexOf("pixel_7 name");
  jar.write("pixel_8 name", at);
  return jar;
}

/** why: a file whose stat size understates what its read streams, as one that grows mid-read does. */
class UnderstatedFilesystem extends MemoryFilesystem {
  override async openFile(path: string): ReturnType<MemoryFilesystem["openFile"]> {
    const file = await super.openFile(path);
    return { close: () => file.close(), read: (range) => file.read(range), size: 1 };
  }
}

/** why: a jar whose open never answers, as one on a stalled mount does; it counts the opens. */
class StalledFilesystem extends MemoryFilesystem {
  opens = 0;
  override async openFile(): ReturnType<MemoryFilesystem["openFile"]> {
    this.opens += 1;
    return new Promise(() => {});
  }
}

/** why: a jar that opens but whose read never yields a byte, as a stalled mount does; it counts cancels and closes. */
class HangingReadFilesystem extends MemoryFilesystem {
  cancels = 0;
  closes = 0;
  reads = 0;
  override async openFile(): ReturnType<MemoryFilesystem["openFile"]> {
    return {
      close: async () => {
        this.closes += 1;
      },
      read: () => {
        this.reads += 1;
        return new ReadableStream<Uint8Array>({
          cancel: () => {
            this.cancels += 1;
          },
        });
      },
      size: 100,
    };
  }
}

/** why: a jar whose open answers only when the test says, after the time bound; it counts closes. */
class LateOpenFilesystem extends MemoryFilesystem {
  closes = 0;
  open: (() => void) | undefined;
  override async openFile(): ReturnType<MemoryFilesystem["openFile"]> {
    return new Promise((resolve) => {
      this.open = () =>
        resolve({
          close: async () => {
            this.closes += 1;
          },
          read: () => new ReadableStream<Uint8Array>(),
          size: 100,
        });
    });
  }
}

class CountingFilesystem extends MemoryFilesystem {
  opens = 0;
  override async openFile(path: string): ReturnType<MemoryFilesystem["openFile"]> {
    this.opens += 1;
    return super.openFile(path);
  }
}

async function planted<Fs extends MemoryFilesystem>(
  files: Readonly<Record<string, Buffer>>,
  filesystem: Fs,
): Promise<Fs> {
  for (const [path, bytes] of Object.entries(files)) {
    if (await filesystem.exists(path)) await filesystem.rm(path);
    await writeFileBytes(filesystem, path, bytes);
  }
  return filesystem;
}

const read = async (
  files: Readonly<Record<string, Buffer>>,
  tool = avdmanager,
  filesystem: MemoryFilesystem = new MemoryFilesystem(),
) =>
  new SdkDeviceDefinitions(
    await planted(files, filesystem),
    new FakeClock(),
    tool,
    limits,
  ).deprecation();

// why: pure logic with many cases (candidate jars, archive bounds, CRCs, the time bound, what is
// kept) that the catalog's surface, which only shows `legacy` present or absent, cannot tell apart.
describe("SdkDeviceDefinitions", () => {
  it.each([
    {
      case: "an sdklib jar straight in the legacy tools package's lib",
      files: { [`${sdk}/tools/lib/sdklib-26.0.0.jar`]: validJar },
      tool: `${sdk}/tools/bin/avdmanager`,
    },
    {
      case: "tools.sdklib.jar after a corrupt sdklib.core.jar",
      files: { [coreJar]: Buffer.from("not a zip archive"), [toolsJar]: validJar },
      tool: avdmanager,
    },
    {
      case: "tools.sdklib.jar after a sdklib.core.jar with no device definitions",
      files: { [coreJar]: deviceDefinitionsJar({}), [toolsJar]: validJar },
      tool: avdmanager,
    },
    {
      case: "tools.sdklib.jar after a sdklib.core.jar whose entry fails its CRC-32",
      files: { [coreJar]: crcBrokenJar(), [toolsJar]: validJar },
      tool: avdmanager,
    },
  ])("answers from $case", async ({ files, tool }) => {
    await expect(read(files, tool)).resolves.toEqual(expected);
  });

  const twoEntries = {
    "a.xml": device("pixel_5").padEnd(600),
    "b.xml": device("pixel_6").padEnd(600),
  };
  it.each([
    {
      case: "a jar whose stat size passes jarBytes",
      filesystem: new MemoryFilesystem(),
      jar: Buffer.concat([validJar, Buffer.alloc(limits.jarBytes)]),
    },
    {
      case: "a jar that streams past jarBytes while its stat size is under it",
      filesystem: new UnderstatedFilesystem(),
      jar: Buffer.concat([validJar, Buffer.alloc(limits.jarBytes)]),
    },
    {
      case: "deflated definitions that together decompress past definitionBytes",
      filesystem: new MemoryFilesystem(),
      jar: deviceDefinitionsJar(twoEntries),
    },
    {
      case: "stored definitions that together pass definitionBytes",
      filesystem: new MemoryFilesystem(),
      jar: deviceDefinitionsJar(twoEntries, ["a.xml", "b.xml"]),
    },
  ])("answers nothing for $case", async ({ filesystem, jar }) => {
    await expect(read({ [coreJar]: jar }, avdmanager, filesystem)).resolves.toBeUndefined();
  });

  it.each([
    { bytes: limits.definitionBytes, answer: new Map([["pixel_5", false]]) },
    { bytes: limits.definitionBytes + 1, answer: undefined },
  ])(
    "with definitions of $bytes bytes against a bound of 1000 answers $answer",
    async ({ bytes, answer }) => {
      // why: the first entry spends the whole budget, so the second is the one byte past it, or nothing.
      const jar = deviceDefinitionsJar({
        "a.xml": device("pixel_5").padEnd(limits.definitionBytes),
        "b.xml": "".padEnd(bytes - limits.definitionBytes),
      });

      await expect(read({ [coreJar]: jar })).resolves.toEqual(answer);
    },
  );

  it("answers nothing once the read passes its time bound, and starts a new read on the next call", async () => {
    const filesystem = await planted({ [coreJar]: validJar }, new StalledFilesystem());
    const clock = new FakeClock();
    const definitions = new SdkDeviceDefinitions(filesystem, clock, avdmanager, limits);

    for (const opens of [1, 2]) {
      let settled = false;
      const answer = definitions.deprecation().finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(filesystem.opens).toBe(opens));
      clock.advance(limits.timeoutMs - 1);
      await Promise.resolve();
      expect(settled).toBe(false);
      clock.advance(1);
      await expect(answer).resolves.toBeUndefined();
    }
  });

  it("cancels a stalled read and closes its file once the time bound passes", async () => {
    const filesystem = await planted({ [coreJar]: validJar }, new HangingReadFilesystem());
    const clock = new FakeClock();
    const answer = new SdkDeviceDefinitions(filesystem, clock, avdmanager, limits).deprecation();
    await vi.waitFor(() => expect(filesystem.reads).toBe(1));

    clock.advance(limits.timeoutMs);

    await expect(answer).resolves.toBeUndefined();
    await vi.waitFor(() => expect([filesystem.cancels, filesystem.closes]).toEqual([1, 1]));
  });

  it("closes a file whose open answers after the time bound, and reads nothing from it", async () => {
    const filesystem = await planted({ [coreJar]: validJar }, new LateOpenFilesystem());
    const clock = new FakeClock();
    const answer = new SdkDeviceDefinitions(filesystem, clock, avdmanager, limits).deprecation();
    await vi.waitFor(() => expect(filesystem.open).toBeDefined());

    clock.advance(limits.timeoutMs);
    await expect(answer).resolves.toBeUndefined();
    filesystem.open?.();

    await vi.waitFor(() => expect(filesystem.closes).toBe(1));
  });

  it("keeps only a successful read, until the jar's size or modification time changes", async () => {
    const filesystem = await planted(
      { [coreJar]: Buffer.from("not a zip") },
      new CountingFilesystem(),
    );
    const definitions = new SdkDeviceDefinitions(filesystem, new FakeClock(), avdmanager, limits);

    await expect(definitions.deprecation()).resolves.toBeUndefined();
    await planted({ [coreJar]: validJar }, filesystem);
    await expect(definitions.deprecation()).resolves.toEqual(expected);
    const opensAfterSuccess = filesystem.opens;
    await expect(definitions.deprecation()).resolves.toEqual(expected);
    expect(filesystem.opens).toBe(opensAfterSuccess);

    await planted(
      { [coreJar]: deviceDefinitionsJar({ "a.xml": device("pixel_9_pro", true) }) },
      filesystem,
    );
    await expect(definitions.deprecation()).resolves.toEqual(new Map([["pixel_9_pro", true]]));
  });
});
