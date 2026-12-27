import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";

import { LIBRARY_PROFILES } from "../../profiles/index.js";
import { AndroidImageTagMissingError } from "./system-images.js";
import { avdmanager, binaries, androidFilesystem, createPart } from "./test-catalog.js";
import {
  ANDROID_HOME_DIRECTORY as home,
  ANDROID_SDK_ROOT as sdk,
  customDeviceXml,
  deviceDefinitionsJar,
  pixelDevices,
  processResult,
  twoPixelDevices,
  writeDevicesXml,
  writeFileBytes,
} from "../../testing.js";

const libraryModels = LIBRARY_PROFILES.map((profile) => profile.name);

function libraryAliases(extra: Record<string, string[]>): Record<string, string[]> {
  return { ...Object.fromEntries(LIBRARY_PROFILES.map((p) => [p.name, [p.id]])), ...extra };
}

function libraryDetails(extra: Record<string, { id: string; legacy?: boolean }>) {
  return { ...Object.fromEntries(LIBRARY_PROFILES.map((p) => [p.name, { id: p.id }])), ...extra };
}

function libraryClasses(extra: Record<string, string>): Record<string, string> {
  return { ...Object.fromEntries(LIBRARY_PROFILES.map((p) => [p.name, p.deviceClass])), ...extra };
}

const withoutNonPhoneImages: Record<string, string[]> = {
  "Automotive (1024p landscape)": [],
  "Automotive (1080p landscape)": [],
  "Medium Desktop": [],
  "Large Desktop": [],
  "Television (1080p)": [],
  "Television (4K)": [],
  "Wear OS Large Round": [],
  "Wear OS Small Round": [],
};

function libraryRuntimes(
  runtimes: string[],
  extra: Record<string, string[]>,
): Record<string, string[]> {
  return { ...Object.fromEntries(LIBRARY_PROFILES.map((p) => [p.name, runtimes])), ...extra };
}

class ReversedReaddirFilesystem extends MemoryFilesystem {
  override async readdir(path: string): Promise<string[]> {
    return (await super.readdir(path)).reverse();
  }
}

// why: a part of a decomposed module (ADR 0063) is tested through its own surface: these build
// `Catalog` directly over a memory filesystem and a scripted `avdmanager`.
describe("Catalog", () => {
  it("resolves the newest installed matching image to a spec of the avd backend, with or without an image tag", async () => {
    const filesystem = await androidFilesystem({
      images: [
        ["34", "google_apis", "x86_64"],
        ["35", "google_apis", "arm64-v8a"],
        ["35", "google_apis", "x86_64"],
      ],
    });
    const runner = new ScriptedProcessRunner([
      processResult(avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    await expect(part.resolveSpec({ model: "Pixel 5", platform: "android" })).resolves.toEqual({
      backend: "avd",
      physical: false,
      model: "Pixel 5",
      osVersion: "35",
      platform: "android",
    });
  });

  it("rejects a missing image naming its API level as the component, and starts no sdkmanager", async () => {
    const filesystem = await androidFilesystem();
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    await expect(
      part.resolveSpec({
        model: "Pixel 5",
        osVersion: "35",
        platform: "android",
      }),
    ).rejects.toMatchObject({ component: "35", downloadable: true, name: "RuntimeMissingError" });
    expect(runner.calls.map((call) => call.command)).not.toContain(binaries.sdkmanager);
  });

  it("lists resolvable models and installed API levels, defaulting to the newest", async () => {
    const filesystem = await androidFilesystem({
      images: [
        ["34", "google_apis", "x86_64"],
        ["35", "google_apis", "x86"],
        ["35", "google_apis", "x86_64"],
      ],
    });
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner, { hostAbi: "x86_64" });

    // why: Strict: with no custom device profile there is no `customModels` key at all, not one
    // present as undefined.
    await expect(part.listCatalog()).resolves.toStrictEqual({
      defaultRuntime: "35",
      images: [
        { abi: "x86_64", runtime: "34", tag: "google_apis" },
        { abi: "x86", runtime: "35", tag: "google_apis" },
        { abi: "x86_64", runtime: "35", tag: "google_apis" },
      ],
      modelAliases: libraryAliases({ "Pixel 5": ["pixel_5"] }),
      modelClasses: libraryClasses({ "Pixel 5": "phone" }),
      modelDetails: libraryDetails({ "Pixel 5": { id: "pixel_5" } }),
      modelRuntimes: libraryRuntimes(["34", "35"], {
        ...withoutNonPhoneImages,
        "Pixel 5": ["34", "35"],
        "Pixel 9": ["35"],
        "Pixel 9 Pro XL": ["35"],
      }),
      models: [...libraryModels, "Pixel 5"],
      runtimes: ["34", "35"],
    });
  });

  it("lists per model the levels where every fitting image is an automated test device image, and still pairs the model with them", async () => {
    const listed = async (images: [string, string, string][]) => {
      const filesystem = await androidFilesystem({ images });
      const runner = new ScriptedProcessRunner([
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      ]);
      return createPart(filesystem, runner).listCatalog();
    };

    const atdBesideGoogleApis = await listed([
      ["35", "google_apis", "arm64-v8a"],
      ["36", "aosp_atd", "arm64-v8a"],
    ]);
    expect(atdBesideGoogleApis.tagOnlyRuntimes?.["Pixel 9"]).toEqual(["36"]);
    expect(atdBesideGoogleApis.modelRuntimes["Pixel 9"]).toEqual(["35", "36"]);
    expect(atdBesideGoogleApis.defaultRuntime).toBe("36");

    const atdBesidePlay = await listed([
      ["36", "google_apis_playstore", "arm64-v8a"],
      ["36", "aosp_atd", "arm64-v8a"],
    ]);
    expect(atdBesidePlay.tagOnlyRuntimes?.["Pixel 6"]).toEqual(["36"]);
    expect(atdBesidePlay.tagOnlyRuntimes?.["Pixel 9"]).toBeUndefined();
  });

  it("pairs no model with an API level whose only image is built for another CPU", async () => {
    const filesystem = await androidFilesystem({
      images: [
        ["33", "google_apis", "x86_64"],
        ["35", "google_apis", "arm64-v8a"],
      ],
    });
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5"]);
    expect(catalog.modelRuntimes).toEqual(
      libraryRuntimes(["35"], {
        ...withoutNonPhoneImages,
        "Pixel 5": ["35"],
        "Pixel 8": ["35"],
        "Pixel 9": ["35"],
        "Pixel 9 Pro XL": ["35"],
      }),
    );
  });

  it("reports no default runtime and no installed API levels without system images", async () => {
    const filesystem = await androidFilesystem({ images: [] });
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    await expect(part.listCatalog()).resolves.toEqual({
      defaultRuntime: undefined,
      images: [],
      modelAliases: libraryAliases({ "Pixel 5": ["pixel_5"] }),
      modelClasses: libraryClasses({ "Pixel 5": "phone" }),
      modelDetails: libraryDetails({ "Pixel 5": { id: "pixel_5" } }),
      modelRuntimes: libraryRuntimes([], { "Pixel 5": [] }),
      models: [...libraryModels, "Pixel 5"],
      runtimes: [],
    });
  });

  it("lists a built-in profile's avdmanager id as another name for its model", async () => {
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(await androidFilesystem(), runner);

    const catalog = await part.listCatalog();

    expect(catalog.modelAliases).toEqual(libraryAliases({ "Pixel 5": ["pixel_5"] }));
  });

  it("lists no other name when the id equals the display name ignoring case", async () => {
    const runner = new ScriptedProcessRunner([
      processResult(
        binaries.avdmanager,
        ["list", "device"],
        `Available devices:\nid: 0 or "pixel_5"\n    Name: Pixel 5\n---------\n` +
          `id: 1 or "Automotive_1024p"\n    Name: automotive_1024p\n`,
      ),
    ]);
    const part = createPart(await androidFilesystem(), runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5", "automotive_1024p"]);
    expect(catalog.modelAliases).toEqual(libraryAliases({ "Pixel 5": ["pixel_5"] }));
  });

  it("resolves every listed name of every listed model, in upper and lower case, to that model", async () => {
    const filesystem = await androidFilesystem({
      images: [
        ["36", "google_apis", "arm64-v8a"],
        ["36", "android-tv", "arm64-v8a"],
        ["36", "android-wear", "arm64-v8a"],
        ["36", "android-automotive", "arm64-v8a"],
        ["36", "android-automotive-playstore", "arm64-v8a"],
        ["36", "android-desktop", "arm64-v8a"],
      ],
    });
    await writeDevicesXml(filesystem, customDeviceXml("My Tablet", 4096));
    const runner = new ScriptedProcessRunner(
      Array.from({ length: 11 }, () =>
        processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
      ),
    );
    const part = createPart(filesystem, runner);
    const catalog = await part.listCatalog();
    const names = catalog.models.flatMap((model) => [
      { model, name: model },
      ...(catalog.modelAliases[model] ?? []).map((name) => ({ model, name })),
    ]);
    expect(names.length).toBeGreaterThan(0);
    expect(names).toContainEqual({ model: "Pixel 5", name: "pixel_5" });
    expect(names).toContainEqual({ model: "Pixel 5", name: "Pixel 5" });
    expect(names).toContainEqual({ model: "My Tablet", name: "My Tablet" });

    for (const { model, name } of names) {
      for (const spelling of [name.toUpperCase(), name.toLowerCase()]) {
        await expect(part.resolveSpec({ model: spelling, platform: "android" })).resolves.toEqual({
          backend: "avd",
          physical: false,
          model,
          osVersion: "36",
          platform: "android",
        });
      }
    }
  });

  it("lists the same models as before other names were listed, for the same profiles", async () => {
    // why: A devices.xml profile named after a built-in id stays listed, and one whose name repeats a
    // built-in name in other letter case does not: both exactly as before this catalog listed
    // other names.
    const filesystem = await androidFilesystem();
    await writeDevicesXml(
      filesystem,
      customDeviceXml("pixel_5", 4096) +
        customDeviceXml("PIXEL 9", 4096) +
        customDeviceXml("My Tablet", 4096),
    );
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5", "pixel_5", "My Tablet"]);
    expect(Object.keys(catalog.modelRuntimes)).toEqual(catalog.models);
  });

  it("marks a model that comes only from devices.xml as custom, and no built-in model", async () => {
    const filesystem = await androidFilesystem();
    await writeDevicesXml(filesystem, customDeviceXml("My Tablet", 4096));
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5", "My Tablet"]);
    expect(catalog.customModels).toEqual(["My Tablet"]);
  });

  describe("model details", () => {
    const definitions = `${sdk}/cmdline-tools/latest/lib/sdklib`;
    const device = (id: string, deprecated?: boolean) =>
      `<d:device${deprecated === undefined ? "" : ` deprecated="${deprecated}"`}>` +
      `<d:name>${id} name</d:name><d:id>${id}</d:id></d:device>`;
    const userDevices =
      twoPixelDevices + `---------\nid: 2 or "my_phone"\n    Name: My Phone\n    OEM : User\n`;

    async function listedDetails(jars: Readonly<Record<string, Buffer>>) {
      const filesystem = await androidFilesystem();
      await writeDevicesXml(filesystem, customDeviceXml("My Tablet", 4096));
      for (const [jar, bytes] of Object.entries(jars)) {
        await writeFileBytes(filesystem, `${definitions}/${jar}`, bytes);
      }
      const runner = new ScriptedProcessRunner([
        processResult(binaries.avdmanager, ["list", "device"], userDevices),
      ]);
      return (await createPart(filesystem, runner).listCatalog()).modelDetails;
    }

    it.each([
      {
        case: "deflated sdklib.core.jar",
        jars: {
          "sdklib.core.jar": deviceDefinitionsJar({
            "devices.xml": device("pixel_9", false),
            "nexus.xml": device("pixel_5", true),
          }),
        },
      },
      {
        case: "stored tools.sdklib.jar when sdklib.core.jar is absent",
        jars: {
          "tools.sdklib.jar": deviceDefinitionsJar(
            { "devices.xml": device("pixel_9"), "nexus.xml": device("pixel_5", true) },
            ["devices.xml", "nexus.xml"],
          ),
        },
      },
    ])(
      "takes legacy from the SDK definitions' deprecated attribute ($case), keeps a custom built-in's id with no legacy, and lists no devices.xml-only model",
      async ({ jars }) => {
        await expect(listedDetails(jars)).resolves.toStrictEqual(
          libraryDetails({
            "My Phone": { id: "my_phone" },
            "Pixel 5": { id: "pixel_5", legacy: true },
            "Pixel 9": { id: "pixel_9", legacy: false },
          }),
        );
      },
    );

    it.each([
      { case: "no jar", jars: {} },
      { case: "a corrupt jar", jars: { "sdklib.core.jar": Buffer.from("not a zip archive") } },
      {
        case: "a jar with no device definitions",
        jars: { "sdklib.core.jar": deviceDefinitionsJar({}) },
      },
    ])("keeps every id and omits legacy with $case", async ({ jars }) => {
      await expect(listedDetails(jars)).resolves.toStrictEqual(
        libraryDetails({
          "My Phone": { id: "my_phone" },
          "Pixel 5": { id: "pixel_5" },
          "Pixel 9": { id: "pixel_9" },
        }),
      );
    });
  });

  it("lists the built-in models and no customModels field when devices.xml cannot be parsed", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.mkdirp(`${home}/.android`);
    await filesystem.writeFileAtomic(`${home}/.android/devices.xml`, "not xml at all {{{");
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5"]);
    expect(catalog).not.toHaveProperty("customModels");
  });

  it("lists models with one avdmanager run", async () => {
    // why: A second answer is scripted, so a second run would be served and counted, not refused.
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
      processResult(binaries.avdmanager, ["list", "device"], twoPixelDevices),
    ]);
    const part = createPart(await androidFilesystem(), runner);

    const catalog = await part.listCatalog();

    expect(catalog.models).toEqual([...libraryModels, "Pixel 5"]);
    expect(catalog.modelAliases).toEqual(libraryAliases({ "Pixel 5": ["pixel_5"] }));
    expect(runner.calls.filter((call) => call.command === binaries.avdmanager)).toHaveLength(1);
  });

  it("lists each system image this machine can run with its API level, tag, and ABI, and neither an image for another CPU nor its level", async () => {
    const filesystem = await androidFilesystem({
      images: [
        ["35", "google_apis_playstore", "arm64-v8a"],
        ["36", "default", "x86_64"],
        ["35", "google_apis", "arm64-v8a"],
      ],
    });
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.images).toEqual([
      { abi: "arm64-v8a", runtime: "35", tag: "google_apis" },
      { abi: "arm64-v8a", runtime: "35", tag: "google_apis_playstore" },
    ]);
    expect(catalog.defaultRuntime).toBe("35");
    expect(catalog.runtimes).toEqual(["35"]);
  });

  it("lists images by API level, then tag, then ABI, whatever order the disk returns them in", async () => {
    // why: Directory listings come back in reverse, so a list read straight off the disk would be in
    // exactly the wrong order at every level.
    const filesystem = await androidFilesystem(
      {
        images: [
          ["9", "google_apis", "x86_64"],
          ["10", "default", "x86_64"],
          ["10", "google_apis", "x86"],
          ["10", "google_apis", "x86_64"],
        ],
      },
      new ReversedReaddirFilesystem(),
    );
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner, { hostAbi: "x86_64" });

    const catalog = await part.listCatalog();

    expect(catalog.images).toEqual([
      { abi: "x86_64", runtime: "9", tag: "google_apis" },
      { abi: "x86_64", runtime: "10", tag: "default" },
      { abi: "x86", runtime: "10", tag: "google_apis" },
      { abi: "x86_64", runtime: "10", tag: "google_apis" },
    ]);
  });

  it("does not list a dot entry under system-images as a tag or an ABI", async () => {
    const filesystem = await androidFilesystem({ images: [["34", "google_apis", "arm64-v8a"]] });
    await filesystem.writeFileAtomic(`${sdk}/system-images/android-34/.DS_Store`, "");
    await filesystem.writeFileAtomic(`${sdk}/system-images/android-34/google_apis/.DS_Store`, "");
    // why: a dot folder that holds `source.properties` passes the image check, so only the
    // dot-entry filter keeps it out.
    await filesystem.mkdirp(`${sdk}/system-images/android-34/google_apis/.hidden`);
    await filesystem.writeFileAtomic(
      `${sdk}/system-images/android-34/google_apis/.hidden/source.properties`,
      "Pkg.Revision=1\n",
    );
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.images).toEqual([{ abi: "arm64-v8a", runtime: "34", tag: "google_apis" }]);
  });

  it("does not list an image that is not installed, even one sdkmanager offers", async () => {
    // why: Only API 34 is installed. An API 35 image is one `sdkmanager` run away, and the part
    // would install it for a lease that allows downloads; the catalog never asks `sdkmanager`
    // and lists the image on disk only. That no download policy reaches `listCatalog` is
    // proved in the dispatcher's tests.
    const filesystem = await androidFilesystem({ images: [["34", "google_apis", "arm64-v8a"]] });
    const runner = new ScriptedProcessRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      processResult(
        binaries.sdkmanager,
        ["--list"],
        "Available Packages:\n  system-images;android-35;google_apis;arm64-v8a | 1 | Google APIs\n",
      ),
    ]);
    const part = createPart(filesystem, runner);

    const catalog = await part.listCatalog();

    expect(catalog.images).toEqual([{ abi: "arm64-v8a", runtime: "34", tag: "google_apis" }]);
    expect(runner.calls.some((call) => call.command === binaries.sdkmanager)).toBe(false);
  });

  describe("image tag", () => {
    async function taggedHarness(
      images: readonly (readonly [string, string, string])[],
      hostAbi = "arm64-v8a",
    ) {
      const filesystem = await androidFilesystem({ images });
      const runner = new ScriptedProcessRunner([
        processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      ]);
      const part = createPart(filesystem, runner, { hostAbi });
      return { part, runner };
    }

    it("fails a tag that is not installed for the API level as a runtime that cannot be downloaded, naming the tag, and starts no sdkmanager", async () => {
      const { part, runner } = await taggedHarness([
        ["34", "google_apis", "arm64-v8a"],
        ["35", "google_apis_playstore", "arm64-v8a"],
      ]);

      const failure = await part
        .resolveSpec({
          imageTag: "google_apis_playstore",
          model: "Pixel 5",
          osVersion: "34",
          platform: "android",
        })
        .catch((error: unknown) => error);

      expect(failure).toMatchObject({
        component: undefined,
        downloadable: false,
        name: "RuntimeMissingError",
      });
      expect((failure as Error).message).toContain("google_apis_playstore");
      expect(runner.calls.map((call) => call.command)).not.toContain(binaries.sdkmanager);
    });

    it("gives a tagged request with no API level the newest API level that has an image of that tag", async () => {
      const { part } = await taggedHarness([
        ["33", "google_apis_playstore", "arm64-v8a"],
        ["34", "google_apis_playstore", "arm64-v8a"],
        ["35", "google_apis", "arm64-v8a"],
      ]);

      await expect(
        part.resolveSpec({
          imageTag: "google_apis_playstore",
          model: "Pixel 5",
          platform: "android",
        }),
      ).resolves.toMatchObject({
        backend: "avd",
        imageTag: "google_apis_playstore",
        osVersion: "34",
      });
    });

    it("counts only images of a named tag that this machine can run, for the worker's default tag and an explicit one alike, and a refusal names the CPUs", async () => {
      const tag = "google_apis_playstore";
      const resolve = async (
        images: readonly (readonly [string, string, string])[],
        defaultTag: boolean,
        hostAbi?: string,
      ) => {
        const { part } = await taggedHarness(images, hostAbi);
        return part
          .resolveSpec({
            imageTag: tag,
            model: "Pixel 5",
            platform: "android",
            ...(defaultTag ? { defaultTag: true as const } : {}),
          })
          .catch((error: unknown) => error);
      };

      for (const defaultTag of [true, false]) {
        expect(
          await resolve(
            [
              ["35", tag, "arm64-v8a"],
              ["36", tag, "x86_64"],
            ],
            defaultTag,
          ),
        ).toMatchObject({ imageTag: tag, osVersion: "35" });
        const foreignOnly = await resolve([["36", tag, "x86_64"]], defaultTag);
        expect(foreignOnly).toBeInstanceOf(AndroidImageTagMissingError);
        expect(foreignOnly).toMatchObject({
          downloadable: false,
          message: `No ${tag} system image is installed for any Android API level: the installed ones are built for another CPU (x86_64), and this machine needs arm64-v8a ones`,
        });
        expect(await resolve([["27", tag, "x86"]], defaultTag, "x86_64")).toMatchObject({
          osVersion: "27",
        });
      }
    });

    it("fails a tag installed for no API level, with no API level named, naming the tag and no API level", async () => {
      const { part } = await taggedHarness([["34", "google_apis", "arm64-v8a"]]);

      const failure = await part
        .resolveSpec({ imageTag: "google_apis_playstore", model: "Pixel 5", platform: "android" })
        .catch((error: unknown) => error);

      expect(failure).toMatchObject({
        component: undefined,
        downloadable: false,
        message: "No google_apis_playstore system image is installed for any Android API level",
        name: "RuntimeMissingError",
      });
    });
  });
});
