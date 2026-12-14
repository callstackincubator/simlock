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

const flagsOf = (graphics: AndroidEmulatorLaunchOptions): string[] => [
  ...(graphics.headless ? ["-no-window"] : []),
  ...(graphics.gpu === "auto" ? [] : ["-gpu", graphics.gpu]),
];

/** why: a seed made under `made`, a copy of it leased, and the daemon after a restart under `now`: the harness of the tests of the graphics a source keeps. */
async function madeUnder(made: AndroidEmulatorLaunchOptions, now: AndroidEmulatorLaunchOptions) {
  const filesystem = await androidFilesystem();
  await writeSeedFiles(filesystem, seedHome);
  const database = await memoryAndroidSourceDatabase();
  const driver = await createDriver(
    filesystem,
    new EmulatorExitingRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      ...makingTheSeed(seedHome, "Android emulator version 36.1.9", flagsOf(made)),
    ]),
    { database, emulator: made, ids: ["one", "two", "three"] },
  );
  const device = await driver.provision(
    await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" }),
  );
  const copyConfig = join(copyHome, "simlock.avd", "config.ini");
  const bootsWith = async (
    flags: readonly string[],
    purpose: "prepare" | "recover" = "prepare",
  ) => {
    const runner = new EmulatorExitingRunner([
      ...(purpose === "recover"
        ? []
        : [processResult(binaries.adb, ["devices"], "List of devices attached\n")]),
      ...bootingAt(
        copyHome,
        purpose === "recover" ? ["-no-snapshot-load"] : ["-snapshot", "simlock_boot"],
        true,
        0,
        flags,
      ),
      markWriteExpectation("emulator-5586", "four"),
    ] satisfies ScriptedProcessExpectation[]);
    const restarted = await createDriver(filesystem, runner, {
      database,
      emulator: now,
      ids: ["four", "five", "six"],
    });
    // why: a recovered copy keeps the port it was found on.
    const leased =
      purpose === "recover"
        ? {
            ...device,
            driverData: { ...(device.driverData as object), port: 5586, serial: "emulator-5586" },
          }
        : device;
    await restarted.makeReady(leased, { purpose });
    return emulatorLaunchArgs(runner).map((args) => args.slice(seedEmulatorLine.length + 2));
  };
  return {
    bootsWith,
    rewriteRecord: async (rewrite: (config: string) => string) =>
      filesystem.writeFileAtomic(copyConfig, rewrite(await filesystem.readFile(copyConfig))),
  };
}

describe("AndroidDriver graphics of a source", () => {
  it("boots a copy of a source with the graphics it records, and one with no record with the configured ones", async () => {
    const swiftshader = { ...launch, gpu: "swiftshader_indirect", headless: true };
    const host = { ...launch, gpu: "host", headless: true };
    const snapshot = ["-snapshot", "simlock_boot"];

    const table = {
      "saved under headless with swiftshader, config now the defaults": await (async () => {
        const world = await madeUnder(swiftshader, launch);
        return await world.bootsWith(flagsOf(swiftshader));
      })(),
      "saved under a window and auto, config now headless with host": await (async () => {
        const world = await madeUnder(launch, host);
        return await world.bootsWith([]);
      })(),
      "the record rewritten as the emulator writes it": await (async () => {
        const world = await madeUnder({ ...launch, gpu: "host" }, launch);
        await world.rewriteRecord((config) =>
          config.replace("simlock.gpu=host", "simlock.gpu = host"),
        );
        return await world.bootsWith(["-gpu", "host"]);
      })(),
      "a recover boot": await (async () => {
        const world = await madeUnder(swiftshader, launch);
        return await world.bootsWith(flagsOf(swiftshader), "recover");
      })(),
      "no record, config now headless with host": await (async () => {
        const world = await madeUnder(launch, host);
        await world.rewriteRecord((config) =>
          config
            .split("\n")
            .filter(
              (line) => !line.startsWith("simlock.headless") && !line.startsWith("simlock.gpu"),
            )
            .join("\n"),
        );
        return await world.bootsWith(flagsOf(host));
      })(),
    };

    expect(table).toEqual({
      "saved under headless with swiftshader, config now the defaults": [
        ["-no-window", "-gpu", "swiftshader_indirect", ...snapshot],
      ],
      "saved under a window and auto, config now headless with host": [snapshot],
      "the record rewritten as the emulator writes it": [["-gpu", "host", ...snapshot]],
      "a recover boot": [["-no-window", "-gpu", "swiftshader_indirect", "-no-snapshot-load"]],
      "no record, config now headless with host": [["-no-window", "-gpu", "host", ...snapshot]],
    });
  });
});
