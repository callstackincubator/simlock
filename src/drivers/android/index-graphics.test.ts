import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ScriptedProcessExpectation } from "../../ports/process/testing.js";
import { type AndroidEmulatorLaunchOptions } from "./index.js";
import {
  androidFilesystem,
  avdDirectory,
  binaries,
  bootingAt,
  createDriver,
  EmulatorExitingRunner,
  emulatorLaunchArgs,
  makingTheSeed,
  markWriteExpectation,
  memoryAndroidSourceDatabase,
  pixelDevices,
  processResult,
  seedEmulatorLine,
  writeSeedFiles,
} from "./testing.js";

const copyHome = join(avdDirectory, "simlock_one");
const seedHome = join(avdDirectory, "sources", "seed_two");
const launch: AndroidEmulatorLaunchOptions = {
  audio: true,
  bootAnimation: true,
  gpu: "auto",
  headless: false,
};

/** why: a seed made under `madeUnder`, a copy of it leased, and the daemon after a restart under `now`: the harness of the tests of the graphics a source keeps. */
async function madeUnder(
  made: AndroidEmulatorLaunchOptions,
  madeFlags: readonly string[],
  now: AndroidEmulatorLaunchOptions,
) {
  const filesystem = await androidFilesystem();
  await writeSeedFiles(filesystem, seedHome);
  const database = await memoryAndroidSourceDatabase();
  const driver = await createDriver(
    filesystem,
    new EmulatorExitingRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      ...makingTheSeed(seedHome, "Android emulator version 36.1.9", madeFlags),
    ]),
    { database, emulator: made, ids: ["one", "two", "three"] },
  );
  const device = await driver.provision(
    await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" }),
  );
  const bootsWith = async (flags: readonly string[]) => {
    const runner = new EmulatorExitingRunner([
      processResult(binaries.adb, ["devices"], "List of devices attached\n"),
      ...bootingAt(copyHome, ["-snapshot", "simlock_boot"], true, 0, flags),
      markWriteExpectation("emulator-5586", "four"),
    ] satisfies ScriptedProcessExpectation[]);
    const restarted = await createDriver(filesystem, runner, {
      database,
      emulator: now,
      ids: ["four", "five", "six"],
    });
    await restarted.makeReady(device);
    return emulatorLaunchArgs(runner);
  };
  return { bootsWith };
}

describe("AndroidDriver graphics of a source", () => {
  it("boots a copy of a source made by this version with the source's recorded graphics, whatever the config says now", async () => {
    const world = await madeUnder(
      { ...launch, gpu: "swiftshader_indirect", headless: true },
      ["-no-window", "-gpu", "swiftshader_indirect"],
      launch,
    );

    const launches = await world.bootsWith(["-no-window", "-gpu", "swiftshader_indirect"]);

    expect(launches).toEqual([
      [
        "-avd",
        "simlock",
        ...seedEmulatorLine,
        "-no-window",
        "-gpu",
        "swiftshader_indirect",
        "-snapshot",
        "simlock_boot",
      ],
    ]);
  });
});
