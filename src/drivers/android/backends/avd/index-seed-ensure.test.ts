import { describe, expect, it } from "vitest";

import { seedWorld, stepSettle } from "../../test-seed-world.js";
import {
  androidFilesystem,
  ANDROID_SDK_ROOT,
  avdDirectory,
  createDriver,
  EmulatorHost,
  memoryAndroidSourceDatabase,
  RecordingRunner,
} from "../../testing.js";

const imageProperties = `${ANDROID_SDK_ROOT}/system-images/android-34/google_apis/arm64-v8a/source.properties`;
const request = { model: "Pixel 5", osVersion: "34", platform: "android" } as const;

describe("the avd backend ensureSeed", () => {
  it("returns the fresh or newly made seed with its resolved image tag and creates no device", async () => {
    const filesystem = await androidFilesystem({
      images: [["34", "google_apis_playstore", "arm64-v8a"]],
    });
    const playstoreProperties = imageProperties.replace("/google_apis/", "/google_apis_playstore/");
    await filesystem.writeFileAtomic(playstoreProperties, "Pkg.Revision=1\n");
    const runner = new RecordingRunner(new EmulatorHost(filesystem).runner());
    const driver = await createDriver(filesystem, runner, { ids: ["one", "two", "three", "four"] });
    const spec = { ...request, physical: false } as const;
    const ensure = () => {
      const ensured = driver.ensureSeed?.(spec);
      if (ensured === undefined) throw new Error("the driver offers no ensureSeed");
      return ensured;
    };
    const made = () => runner.calls.filter((call) => call.args[0] === "create").length;

    const [first, second] = await Promise.all([ensure(), ensure()]);
    expect([first.sourceId, second.sourceId], "two calls at once make one seed").toEqual([
      "seed_one",
      "seed_one",
    ]);
    expect(made(), "none: the seed is made").toBe(1);
    expect(first).toMatchObject({ imageTag: "google_apis_playstore", leases: 0, settled: false });
    await expect(
      filesystem.readdir(avdDirectory),
      "no device folder is created",
    ).resolves.not.toContainEqual(expect.stringMatching(/^simlock_/));

    await expect(ensure(), "fresh: answered as it is").resolves.toMatchObject({
      imageTag: "google_apis_playstore",
      sourceId: "seed_one",
    });
    expect(made(), "fresh: nothing is made again").toBe(1);

    await filesystem.writeFileAtomic(playstoreProperties, "Pkg.Revision=2\n");
    await expect(ensure(), "stale: remade").resolves.toMatchObject({ sourceId: "seed_two" });
    expect(made()).toBe(2);
    await expect(driver.listSources()).resolves.toMatchObject([{ id: "seed_two" }]);

    // why: the answer carries the seed's lease count, whether it is settled and its size, which a seed no lease copied from does not show.
    const world = await seedWorld();
    const ensureWorld = () => {
      const ensured = world.driver.ensureSeed?.(world.spec);
      if (ensured === undefined) throw new Error("the driver offers no ensureSeed");
      return ensured;
    };
    const [listed] = await world.driver.listSources();
    const quick = await ensureWorld();
    expect(quick, "a quick seed one lease copied from").toMatchObject({
      leases: 1,
      settled: false,
      sourceId: "seed_two",
    });
    expect(listed?.sizeBytes, "the fixture seed has a size").toBeGreaterThan(0);
    expect(quick.sizeBytes).toBe(listed?.sizeBytes);

    const settling = world.driver.settleSeed?.("seed_two", {
      signal: new AbortController().signal,
    });
    await stepSettle(world, 100);
    await settling;
    await expect(ensureWorld(), "the settled seed").resolves.toMatchObject({
      leases: 0,
      settled: true,
      sourceId: "seed_three",
    });
  });

  it("names the image tag a spec that names none is seeded under: the tag its seed is listed with", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.writeFileAtomic(imageProperties, "Pkg.Revision=1\n");
    const playstore = `${ANDROID_SDK_ROOT}/system-images/android-34/google_apis_playstore/arm64-v8a`;
    await filesystem.mkdirp(playstore);
    await filesystem.writeFileAtomic(`${playstore}/source.properties`, "Pkg.Revision=1\n");
    const database = await memoryAndroidSourceDatabase();
    const driver = await createDriver(
      filesystem,
      new RecordingRunner(new EmulatorHost(filesystem).runner()),
      {
        database,
        ids: ["one"],
      },
    );
    const spec = await driver.resolveSpec(request);

    const tag = await driver.defaultSeedImageTag?.(spec);
    await driver.ensureSeed?.(spec);
    const [listed] = await driver.listSources();

    expect(tag, "the tag is named before any seed exists").toBeTypeOf("string");
    expect(listed?.imageTag).toBe(tag);
    await expect(
      driver.defaultSeedImageTag?.({ ...spec, imageTag: "google_apis_playstore" }),
      "a spec that names a tag keeps it",
    ).resolves.toBe("google_apis_playstore");
  });

  it("answers whether a provision would make a new seed now, as the provision would act, and changes nothing", async () => {
    const filesystem = await androidFilesystem();
    await filesystem.writeFileAtomic(imageProperties, "Pkg.Revision=1\n");
    const playstore = `${ANDROID_SDK_ROOT}/system-images/android-34/google_apis_playstore/arm64-v8a`;
    await filesystem.mkdirp(playstore);
    await filesystem.writeFileAtomic(`${playstore}/source.properties`, "Pkg.Revision=1\n");
    const host = new EmulatorHost(filesystem);
    const runner = new RecordingRunner(host.runner());
    const database = await memoryAndroidSourceDatabase();
    const driver = await createDriver(filesystem, runner, { database, ids: ["one", "two"] });
    const spec = await driver.resolveSpec(request);
    const needs = (asked = spec) => {
      const answer = driver.needsSeedMake?.(asked);
      if (answer === undefined) throw new Error("the driver offers no needsSeedMake");
      return answer;
    };
    const made = () => runner.calls.filter((call) => call.args[0] === "create").length;

    expect(await needs(), "no seed").toBe(true);
    expect(made(), "asking makes nothing").toBe(0);
    await driver.ensureSeed?.(spec);
    expect(await needs(), "a fresh one, the spec without an image tag").toBe(false);
    expect(
      await needs({ ...spec, imageTag: "google_apis_playstore" }),
      "only one of another image tag",
    ).toBe(true);

    const otherGraphics = await createDriver(filesystem, runner, {
      database,
      emulator: { audio: true, bootAnimation: true, gpu: "host", headless: true },
      ids: ["three"],
    });
    await expect(
      otherGraphics.needsSeedMake?.(spec),
      "the launch graphics changed since the seed was made",
    ).resolves.toBe(true);

    host.version = "Android emulator version 36.1.10";
    const updatedEmulator = await createDriver(filesystem, runner, { database, ids: ["four"] });
    await expect(
      updatedEmulator.needsSeedMake?.(spec),
      "the emulator was updated since the seed was made",
    ).resolves.toBe(true);
    host.version = "Android emulator version 36.1.9";

    await filesystem.writeFileAtomic(imageProperties, "Pkg.Revision=2\n");
    expect(await needs(), "its image was updated").toBe(true);
    await expect(driver.listSources(), "the stale seed is still listed").resolves.toMatchObject([
      { id: "seed_one" },
    ]);
    expect(made(), "nothing was made again").toBe(1);
  });
});
