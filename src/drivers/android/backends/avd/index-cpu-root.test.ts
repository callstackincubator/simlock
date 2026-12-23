import { describe, expect, it } from "vitest";

import type { VirtualDriverDevice } from "../../../../driver-api/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import type { ProcessEntry } from "../../../../ports/supervision/index.js";
import { androidFilesystem, createDriver } from "../../testing.js";

describe("the Android driver names an emulator's root process for the CPU figures", () => {
  const driverData = {
    avdName: "simlock",
    configHash: "hash",
    port: 5586,
    serial: "emulator-5586",
  };
  const device = (data: unknown) =>
    ({ address: "emulator-5586", deviceId: "device-1", driverData: data }) as VirtualDriverDevice;
  const entry = (pid: number, ppid: number, command: string): ProcessEntry => ({
    command,
    cpuSeconds: 1,
    pid,
    ppid,
  });
  const wrapper = (pid: number, port = 5586) =>
    entry(pid, 1, `/sdk/emulator/emulator -avd simlock -port ${String(port)} -no-snapshot-save`);
  const qemu = (pid: number, ppid: number, port = 5586) =>
    entry(
      pid,
      ppid,
      `/sdk/emulator/qemu/qemu-system-aarch64 -avd simlock -port ${String(port)} -no-snapshot-save`,
    );
  const adb = entry(50, 1, "adb -s emulator-5586 shell getprop sys.boot_completed");

  it.each([
    ["the emulator with its qemu child", [wrapper(10), qemu(11, 10)], driverData, 10],
    ["only the qemu process carrying the arguments", [qemu(11, 1)], driverData, 11],
    ["adb beside the emulator", [adb, wrapper(10), qemu(11, 10)], driverData, 10],
    ["another device's port", [wrapper(10, 5588)], driverData, undefined],
    ["port 55860 for 5586", [wrapper(10, 55860)], driverData, undefined],
    ["two unrelated matches", [wrapper(10), wrapper(20)], driverData, undefined],
    [
      "an option that only ends in -port",
      [entry(10, 1, "/sdk/emulator/emulator --no-port 5586")],
      driverData,
      undefined,
    ],
    [
      "driver data it cannot read",
      [wrapper(10)],
      { avdName: "simlock", configHash: "hash", port: 5586 },
      undefined,
    ],
  ])(
    "answers the emulator started for the device's console port: %s",
    async (_name, processes, data, expected) => {
      const driver = await createDriver(await androidFilesystem(), new ScriptedProcessRunner([]));

      expect(driver.cpuRoot(device(data), processes)).toBe(expected);
    },
  );
});
