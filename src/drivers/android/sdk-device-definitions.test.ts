import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../ports/index.js";

import { readSdkDeviceDeprecation } from "./sdk-device-definitions.js";
import { ANDROID_SDK_ROOT as sdk, deviceDefinitionsJar, writeFileBytes } from "./testing.js";

const cmdlineTools = `${sdk}/cmdline-tools/latest`;
const avdmanager = `${cmdlineTools}/bin/avdmanager`;
const limits = { definitionBytes: 1000, jarBytes: 4096 };

const device = (id: string, deprecated = false) =>
  `<d:device deprecated="${deprecated}"><d:name>${id} name</d:name><d:id>${id}</d:id></d:device>`;
const validJar = deviceDefinitionsJar({ "nexus.xml": device("pixel_5", true) });
const expected = new Map([["pixel_5", true]]);

/** why: a file whose stat size understates what its read streams, as one that grows mid-read does. */
class UnderstatedFilesystem extends MemoryFilesystem {
  override async openFile(path: string): ReturnType<MemoryFilesystem["openFile"]> {
    const file = await super.openFile(path);
    return { close: () => file.close(), read: (range) => file.read(range), size: 1 };
  }
}

async function planted(
  files: Readonly<Record<string, Buffer>>,
  filesystem = new MemoryFilesystem(),
): Promise<MemoryFilesystem> {
  for (const [path, bytes] of Object.entries(files)) await writeFileBytes(filesystem, path, bytes);
  return filesystem;
}

describe("readSdkDeviceDeprecation", () => {
  it.each([
    {
      avdmanager: `${sdk}/tools/bin/avdmanager`,
      case: "an sdklib jar straight in the legacy tools package's lib",
      files: { [`${sdk}/tools/lib/sdklib-26.0.0.jar`]: validJar },
    },
    {
      avdmanager,
      case: "tools.sdklib.jar after a corrupt sdklib.core.jar",
      files: {
        [`${cmdlineTools}/lib/sdklib/sdklib.core.jar`]: Buffer.from("not a zip archive"),
        [`${cmdlineTools}/lib/sdklib/tools.sdklib.jar`]: validJar,
      },
    },
    {
      avdmanager,
      case: "tools.sdklib.jar after a sdklib.core.jar with no device definitions",
      files: {
        [`${cmdlineTools}/lib/sdklib/sdklib.core.jar`]: deviceDefinitionsJar({}),
        [`${cmdlineTools}/lib/sdklib/tools.sdklib.jar`]: validJar,
      },
    },
  ])("answers from $case", async ({ avdmanager: tool, files }) => {
    await expect(readSdkDeviceDeprecation(await planted(files), tool, limits)).resolves.toEqual(
      expected,
    );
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
    const files = { [`${cmdlineTools}/lib/sdklib/sdklib.core.jar`]: jar };

    await expect(
      readSdkDeviceDeprecation(await planted(files, filesystem), avdmanager, limits),
    ).resolves.toBeUndefined();
  });

  it("reads each of the same two definitions when they fit definitionBytes together", async () => {
    const files = {
      [`${cmdlineTools}/lib/sdklib/sdklib.core.jar`]: deviceDefinitionsJar({
        "a.xml": device("pixel_5").padEnd(400),
        "b.xml": device("pixel_6", true).padEnd(400),
      }),
    };

    await expect(
      readSdkDeviceDeprecation(await planted(files), avdmanager, limits),
    ).resolves.toEqual(
      new Map([
        ["pixel_5", false],
        ["pixel_6", true],
      ]),
    );
  });
});
