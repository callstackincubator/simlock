import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ScriptedProcessExpectation } from "../../../../ports/process/testing.js";
import { type AndroidEmulatorLaunchOptions } from "../../index.js";
import {
  androidFilesystem,
  avdDirectory,
  binaries,
  bootingAt,
  createDriver,
  EmulatorExitingRunner,
  emulatorLaunchArgs,
  legacyHash,
  makingTheSeed,
  markWriteExpectation,
  memoryAndroidSourceDatabase,
  pixelDevices,
  processResult,
  seedEmulatorLine,
  guestWriteSteps,
  seedStages,
  writeSeedFiles,
} from "../../testing.js";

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
  ...(graphics.gpu === "auto" ? [] : ["-gpu", graphics.gpu.trim()]),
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
  /** why: a seed an older version made has no record, and its hash names the graphics only when they were not the defaults of the time. */
  const madeByOlderVersion = async (graphicsInputs: readonly string[]) => {
    const row = database
      .prepare("SELECT image_identity, emulator_version FROM android_source_data")
      .get() as { image_identity: string; emulator_version: string };
    await rewriteRecord(withoutRecord);
    database
      .prepare("UPDATE android_source_data SET config_hash = ?")
      .run(
        legacyHash([
          row.image_identity,
          row.emulator_version,
          "hw.ramSize=2048",
          ...graphicsInputs,
          "wifi=-feature -WiFiPacketStream",
        ]),
      );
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

const savedHome = join(avdDirectory, "sources", "baseline_four");
const newCopy = join(avdDirectory, "simlock_four");
const serial = "emulator-5586";
const savedConfig =
  "hw.device.name=pixel_5\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/\nhw.ramSize=2048\n";

/** why: a baseline saved from a leased device, made under `made`, then the daemon restarted under another config. */
async function baselineMadeUnder(made: AndroidEmulatorLaunchOptions) {
  const flags = flagsOf(made);
  const filesystem = await androidFilesystem();
  await writeSeedFiles(filesystem, seedHome, savedConfig);
  const database = await memoryAndroidSourceDatabase();
  const stage = seedStages(savedHome, "Android emulator version 36.1.9", flags);
  const driver = await createDriver(
    filesystem,
    new EmulatorExitingRunner([
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      ...makingTheSeed(seedHome, "Android emulator version 36.1.9", flags),
      processResult(binaries.adb, ["devices"], "List of devices attached\n"),
      ...bootingAt(copyHome, ["-snapshot", "simlock_boot"], true, 0, flags),
      markWriteExpectation(serial, "three"),
      processResult(
        binaries.adb,
        ["-s", serial, "emu", "avd", "path"],
        `${join(copyHome, "simlock.avd")}\r\nOK\r\n`,
      ),
      ...guestWriteSteps(serial, copyHome),
      processResult(
        binaries.adb,
        ["-s", serial, "emu", "avd", "path"],
        `${join(copyHome, "simlock.avd")}\r\nOK\r\n`,
      ),
      processResult(binaries.adb, ["-s", serial, "shell", "sync"]),
      processResult(binaries.adb, ["-s", serial, "shell", "reboot", "-p"]),
      stage.devices,
      ...stage.secondBoot,
      stage.save,
      stage.list,
      stage.probe,
      stage.kill,
    ]),
    { database, emulator: made, ids: ["one", "two", "three", "four"] },
  );
  const spec = await driver.resolveSpec({
    model: "Pixel 5",
    osVersion: "34",
    platform: "android",
  });
  const ready = await driver.makeReady(await driver.provision(spec));
  await driver.saveSource({ ...ready, physical: false as const });
  return {
    database,
    filesystem,
    olderHash: async (graphicsInputs: readonly string[]) => {
      const row = database
        .prepare(
          "SELECT image_identity, emulator_version FROM android_source_data WHERE kind = 'baseline'",
        )
        .get() as { image_identity: string; emulator_version: string };
      await filesystem.writeFileAtomic(join(savedHome, "simlock.avd", "config.ini"), savedConfig);
      database
        .prepare("UPDATE android_source_data SET config_hash = ? WHERE kind = 'baseline'")
        .run(
          legacyHash([
            row.image_identity,
            row.emulator_version,
            "hw.device.name=pixel_5\nhw.ramSize=2048\nimage.sysdir.1=system-images/android-34/google_apis/arm64-v8a/",
            ...graphicsInputs,
          ]),
        );
    },
    spec,
  };
}

describe("the avd backend graphics of a source", () => {
  it("boots a copy of a source with the graphics it records, and one with no record with the configured ones", async () => {
    const swiftshader = { ...launch, gpu: "swiftshader_indirect", headless: true };
    const host = { ...launch, gpu: "host", headless: true };
    const snapshot = ["-snapshot", "simlock_boot"];

    const withoutAfterRewrite = async (rewrite: (config: string) => string) => {
      const world = await madeUnder(launch, host);
      await world.rewriteRecord(rewrite);
      return await world.bootsWith(flagsOf(host));
    };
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
      "an unknown headless value": await withoutAfterRewrite((config) =>
        config.replace("simlock.headless=false", "simlock.headless=maybe"),
      ),
      "one key missing": await withoutAfterRewrite((config) =>
        config
          .split("\n")
          .filter((line) => !line.startsWith("simlock.gpu"))
          .join("\n"),
      ),
    };

    expect(table).toEqual({
      "saved under headless with swiftshader, config now the defaults": [
        ["-no-window", "-gpu", "swiftshader_indirect", ...snapshot],
      ],
      "saved under a window and auto, config now headless with host": [snapshot],
      "the record rewritten as the emulator writes it": [["-gpu", "host", ...snapshot]],
      "a recover boot": [["-no-window", "-gpu", "swiftshader_indirect", "-no-snapshot-load"]],
      "no record, config now headless with host": [["-no-window", "-gpu", "host", ...snapshot]],
      "an unknown headless value": [["-no-window", "-gpu", "host", ...snapshot]],
      "one key missing": [["-no-window", "-gpu", "host", ...snapshot]],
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
      "made under a gpu with a space after it, config the same": await listed(
        await madeUnder({ ...launch, gpu: "host " }),
        { ...launch, gpu: "host " },
      ),
      "older, names no graphics, config a window and auto": await listed(olderWindow, launch),
      "older, names no graphics, config headless": await listed(olderHeadless, headless),
      "older, names headless and auto, config the same": await listed(olderNamed, headless),
    }).toEqual({
      "made under auto, config now host": changed,
      "made under auto, config the same": undefined,
      "made under a gpu with a space after it, config the same": undefined,
      "older, names no graphics, config a window and auto": undefined,
      "older, names no graphics, config headless": changed,
      "older, names headless and auto, config the same": undefined,
    });

    const kept = await olderWindow.restarted(launch, [
      processResult(binaries.avdmanager, ["list", "device"], pixelDevices),
      processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
    ]);
    await kept.driver.provision(olderWindow.spec);
    await expect(
      olderWindow.filesystem.readFile(join(newCopy, "simlock.avd", "config.ini")),
      "the copy of a kept older seed records the graphics the seed was made under",
    ).resolves.toContain("simlock.headless=false\nsimlock.gpu=auto");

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

  it("keeps a baseline usable whatever the config says now, and boots its copy under the graphics the baseline has", async () => {
    const outcome = async (
      made: AndroidEmulatorLaunchOptions,
      now: AndroidEmulatorLaunchOptions | undefined,
      older: readonly string[] | undefined,
      copyFlags: readonly string[],
    ) => {
      const world = await baselineMadeUnder(made);
      if (older !== undefined) await world.olderHash(older);
      const runner = new EmulatorExitingRunner([
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        ...bootingAt(newCopy, ["-snapshot", "simlock_boot"], true, 0, copyFlags),
        markWriteExpectation(serial, "five"),
      ]);
      const restarted = await createDriver(world.filesystem, runner, {
        database: world.database,
        ...(now === undefined ? {} : { emulator: now }),
        ids: ["four", "five", "six"],
      });
      const [listed] = (await restarted.listSources()).filter(({ kind }) => kind === "baseline");
      if (listed?.staleReason !== undefined) return listed.staleReason;
      const copy = await restarted.provision(world.spec, { source: "baseline_four" });
      await restarted.makeReady(copy);
      return emulatorLaunchArgs(runner).map((args) => args.slice(seedEmulatorLine.length + 2));
    };
    const changed = "android.emulator launch settings changed";
    const host = { ...launch, gpu: "host", headless: true };

    const snapshot = ["-snapshot", "simlock_boot"];

    expect({
      "made by this version, config changed": await outcome(launch, host, undefined, []),
      "older, names no graphics, config headless with host": await outcome(launch, host, [], []),
      "older, names headless and host, config the same": await outcome(
        launch,
        host,
        ["headless=true", "gpu=host"],
        ["-no-window", "-gpu", "host"],
      ),
      "older, names a mode that is neither the default nor the wanted one": await outcome(
        launch,
        host,
        ["headless=false", "gpu=swiftshader_indirect"],
        ["-gpu", "swiftshader_indirect"],
      ),
      "older, names the mode configured now, which no list holds": await outcome(
        launch,
        { ...launch, gpu: "custom_mode" },
        ["headless=false", "gpu=custom_mode"],
        ["-gpu", "custom_mode"],
      ),
      "older, names no graphics, config unset": await outcome(launch, undefined, [], []),
      "made headless, config unset": await outcome(
        { ...launch, headless: true },
        undefined,
        undefined,
        ["-no-window"],
      ),
      "older, a hash no graphics match": await outcome(
        launch,
        host,
        ["headless=true", "gpu=bogus"],
        [],
      ),
    }).toEqual({
      "made by this version, config changed": [snapshot],
      "older, names no graphics, config headless with host": [snapshot],
      "older, names headless and host, config the same": [
        ["-no-window", "-gpu", "host", ...snapshot],
      ],
      "older, names a mode that is neither the default nor the wanted one": [
        ["-gpu", "swiftshader_indirect", ...snapshot],
      ],
      "older, names the mode configured now, which no list holds": [
        ["-gpu", "custom_mode", ...snapshot],
      ],
      "older, names no graphics, config unset": [snapshot],
      "made headless, config unset": [["-no-window", ...snapshot]],
      "older, a hash no graphics match": changed,
    });
  });

  it("saves a leased device as a baseline under the graphics wanted now, not those of the device, so the save's boot and later copies start under them", async () => {
    const host = ["-gpu", "host"];
    const secondSaved = join(avdDirectory, "sources", "baseline_six");
    const deviceHome = join(avdDirectory, "simlock_four");
    const laterCopy = join(avdDirectory, "simlock_seven");
    const snapshot = ["-snapshot", "simlock_boot"];
    const afterSave = async (onDevice: "recorded" | "rewritten" | "none") => {
      const recordedOnDevice = onDevice !== "none";
      const world = await baselineMadeUnder(launch);
      const stage = seedStages(secondSaved, "Android emulator version 36.1.9", host);
      const runner = new EmulatorExitingRunner([
        processResult(binaries.emulator, ["-version"], "Android emulator version 36.1.9"),
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        ...bootingAt(deviceHome, snapshot, true, 0, recordedOnDevice ? [] : host),
        markWriteExpectation(serial, "five"),
        processResult(
          binaries.adb,
          ["-s", serial, "emu", "avd", "path"],
          `${join(deviceHome, "simlock.avd")}\r\nOK\r\n`,
        ),
        ...guestWriteSteps(serial, deviceHome),
        processResult(
          binaries.adb,
          ["-s", serial, "emu", "avd", "path"],
          `${join(deviceHome, "simlock.avd")}\r\nOK\r\n`,
        ),
        processResult(binaries.adb, ["-s", serial, "shell", "sync"]),
        processResult(binaries.adb, ["-s", serial, "shell", "reboot", "-p"]),
        stage.devices,
        ...stage.secondBoot,
        stage.save,
        stage.list,
        stage.probe,
        stage.kill,
        processResult(binaries.adb, ["devices"], "List of devices attached\n"),
        ...bootingAt(laterCopy, snapshot, true, 0, host),
        markWriteExpectation(serial, "eight"),
      ]);
      const restarted = await createDriver(world.filesystem, runner, {
        database: world.database,
        emulator: { ...launch, gpu: "host" },
        ids: ["four", "five", "six", "seven", "eight"],
      });
      const copy = await restarted.provision(world.spec, { source: "baseline_four" });
      if (onDevice !== "recorded") {
        // why: a device leased before the update has no record; one the emulator booted has its keys rewritten with spaces around `=`.
        const path = join(deviceHome, "simlock.avd", "config.ini");
        const config = await world.filesystem.readFile(path);
        await world.filesystem.writeFileAtomic(
          path,
          onDevice === "none"
            ? config
                .split("\n")
                .filter((line) => !/^simlock\.(headless|gpu)=/.test(line))
                .join("\n")
            : config.replace(/^(simlock\.(?:headless|gpu))=/gm, "$1 = "),
        );
      }
      const device = await restarted.makeReady(copy);
      await restarted.saveSource({ ...device, physical: false as const });
      await restarted.makeReady(await restarted.provision(world.spec, { source: "baseline_six" }));
      return emulatorLaunchArgs(runner).map((args) => args.slice(seedEmulatorLine.length + 2));
    };

    expect({
      "a device copied from a baseline recorded under auto": await afterSave("recorded"),
      "a device whose record the emulator rewrote with spaces": await afterSave("rewritten"),
      "a device with no record": await afterSave("none"),
    }).toEqual({
      "a device copied from a baseline recorded under auto": [
        snapshot,
        [...host, "-no-snapshot-load"],
        [...host, ...snapshot],
      ],
      "a device whose record the emulator rewrote with spaces": [
        snapshot,
        [...host, "-no-snapshot-load"],
        [...host, ...snapshot],
      ],
      "a device with no record": [
        [...host, ...snapshot],
        [...host, "-no-snapshot-load"],
        [...host, ...snapshot],
      ],
    });
  });
});
