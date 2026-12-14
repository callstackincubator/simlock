import { describe, expect, it } from "vitest";

import { FakeClock } from "../../ports/clock/index.js";
import type { AndroidDriverDiagnostic, AndroidEmulatorLaunchOptions } from "./index.js";
import {
  androidFilesystem,
  binaries,
  createDriver,
  EmulatorHost,
  memoryAndroidSourceDatabase,
  RecordingRunner,
} from "./testing.js";

const hostIfUsable: AndroidEmulatorLaunchOptions = {
  audio: true,
  bootAnimation: true,
  gpu: "host-if-usable",
  headless: true,
};

/** why: what emulator 36.5.11 printed on an M3 Pro for `-gpu host`, the lines the trial reads (ADR 0120 §5). */
const appleLog = [
  "emuglConfig_init: vulkan_mode_selected:host gles_mode_selected:host",
  "Graphics Adapter Vendor Google (Apple)",
  "Graphics Adapter Android Emulator OpenGL ES Translator (Apple M3 Pro)",
  "",
].join("\n");

async function hostGpuWorld() {
  const filesystem = await androidFilesystem();
  const host = new EmulatorHost(filesystem);
  const runner = new RecordingRunner(host.runner());
  const database = await memoryAndroidSourceDatabase();
  const diagnostics: AndroidDriverDiagnostic[] = [];
  const driver = await createDriver(filesystem, runner, {
    clock: new FakeClock(),
    database,
    emulator: hostIfUsable,
    ids: ["one", "two", "three", "four"],
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });
  const spec = await driver.resolveSpec({ model: "Pixel 5", osVersion: "34", platform: "android" });
  /** why: the arguments of every emulator start, in order. */
  const launches = () =>
    runner.calls
      .filter((call) => call.command === binaries.emulator && call.args.includes("-avd"))
      .map((call) => call.args);
  const seedMakes = () =>
    runner.calls.filter((call) => call.command === binaries.avdmanager && call.args[0] === "create")
      .length;
  const checks = () => diagnostics.filter(({ kind }) => kind === "host-gpu-checked");
  return { checks, driver, host, launches, seedMakes, spec };
}

describe("a worker on host-if-usable with no answer", () => {
  it("makes a seed on a host whose GPU works; the trial boot is the seed's first boot, no boot is added, the answer is recorded and logged", async () => {
    const world = await hostGpuWorld();
    world.host.launchBehaviour = () => ({ log: appleLog });

    const device = await world.driver.provision(world.spec);
    await world.driver.makeReady(device);

    const gpuOf = (args: readonly string[]) =>
      args.slice(args.indexOf("-gpu"), args.indexOf("-gpu") + 2);
    expect(world.launches().map(gpuOf)).toEqual([
      ["-gpu", "host"],
      ["-gpu", "host"],
      ["-gpu", "host"],
    ]);
    expect(world.launches().flat()).not.toContain("host-if-usable");
    expect(world.seedMakes()).toBe(1);
    expect(world.checks()).toEqual([
      {
        detail: "Apple M3 Pro",
        emulatorVersion: "Android emulator version 36.1.9",
        kind: "host-gpu-checked",
        usable: true,
      },
    ]);
  });
});
