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
async function madeUnder(
  made: AndroidEmulatorLaunchOptions,
  now: AndroidEmulatorLaunchOptions = launch,
) {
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
  const seedConfig = join(seedHome, "simlock.avd", "config.ini");
  /** why: the record is rewritten in the copy and in the seed it came from, the two a source's graphics are read from. */
  const rewriteRecord = async (rewrite: (config: string) => string) => {
    for (const path of [copyConfig, seedConfig]) {
      await filesystem.writeFileAtomic(path, rewrite(await filesystem.readFile(path)));
    }
  };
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
  const spec = await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" });
  const withoutRecord = (config: string) =>
    config
      .split("\n")
      .filter((line) => !line.startsWith("simlock.headless") && !line.startsWith("simlock.gpu"))
      .join("\n");
  /** why: the daemon after a restart, under the config `now`; the sources it lists and the copy a lease makes. */
  const restarted = async (
    config: AndroidEmulatorLaunchOptions,
    expectations: readonly ScriptedProcessExpectation[],
  ) => {
    const runner = new EmulatorExitingRunner([...expectations]);
    const reopened = await createDriver(filesystem, runner, {
      database,
      emulator: config,
      ids: ["four", "five", "six"],
    });
    return { driver: reopened, runner };
  };
  /** why: a seed an older version made has no record, and its hash names the graphics only when they were not the defaults of the time; no public surface writes one, so the hash is rebuilt with the same FNV-1a over the parts that version took. */
  const madeByOlderVersion = async (graphicsInputs: readonly string[]) => {
    const row = database
      .prepare("SELECT image_identity, emulator_version FROM android_source_data")
      .get() as { image_identity: string; emulator_version: string };
    await rewriteRecord(withoutRecord);
    let hash = 0x811c9dc5;
    for (const character of [
      row.image_identity,
      row.emulator_version,
      "hw.ramSize=2048",
      ...graphicsInputs,
      "wifi=-feature -WiFiPacketStream",
    ].join("\u0000")) {
      hash ^= character.charCodeAt(0);
      hash = Math.imul(hash, 0x01000193);
    }
    database
      .prepare("UPDATE android_source_data SET config_hash = ?")
      .run((hash >>> 0).toString(16).padStart(8, "0"));
  };
  return {
    bootsWith,
    filesystem,
    madeByOlderVersion,
    restarted,
    rewriteRecord,
    spec,
    withoutRecord,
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

  it("lists a seed stale when its graphics differ from the wanted ones, and makes it again under them at the next lease", async () => {
    const listed = async (
      world: Awaited<ReturnType<typeof madeUnder>>,
      now: AndroidEmulatorLaunchOptions,
    ) => {
      const { driver } = await world.restarted(now, [
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
      ]);
      return (await driver.listSources())[0]?.staleReason;
    };
    const changed = "android.emulator launch settings changed";
    const host = { ...launch, gpu: "host" };
    const headless = { ...launch, headless: true };

    const auto = await madeUnder(launch);
    const olderWindow = await madeUnder(launch);
    await olderWindow.madeByOlderVersion([]);
    const olderHeadless = await madeUnder(launch);
    await olderHeadless.madeByOlderVersion([]);
    const olderNamed = await madeUnder(launch);
    await olderNamed.madeByOlderVersion(["headless=true", "gpu=auto"]);

    expect({
      "made under auto, config now host": await listed(auto, host),
      "made under auto, config the same": await listed(await madeUnder(launch), launch),
      "older, names no graphics, config a window and auto": await listed(olderWindow, launch),
      "older, names no graphics, config headless": await listed(olderHeadless, headless),
      "older, names headless and auto, config the same": await listed(olderNamed, headless),
    }).toEqual({
      "made under auto, config now host": changed,
      "made under auto, config the same": undefined,
      "older, names no graphics, config a window and auto": undefined,
      "older, names no graphics, config headless": changed,
      "older, names headless and auto, config the same": undefined,
    });

    const newHome = join(avdDirectory, "sources", "seed_five");
    await writeSeedFiles(auto.filesystem, newHome);
    const again = await auto.restarted(host, [
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
      ...makingTheSeed(newHome, "Android emulator version 36.1.9", ["-gpu", "host"]).slice(1),
    ]);

    await again.driver.provision(auto.spec);

    expect(
      emulatorLaunchArgs(again.runner).map((args) => args.slice(seedEmulatorLine.length + 2)),
    ).toEqual([
      ["-gpu", "host", "-no-snapshot-load"],
      ["-gpu", "host", "-no-snapshot-load"],
    ]);
  });
});
