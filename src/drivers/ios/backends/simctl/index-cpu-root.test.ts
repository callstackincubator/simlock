import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { VirtualDriverDevice } from "../../../../driver-api/index.js";
import type { ProcessEntry } from "../../../../ports/supervision/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { startSandboxed } from "../../test-jail.js";
import { createSlimDriver, driverData } from "../../test-slim.js";

describe("the iOS driver names a simulator's root process for the CPU figures", () => {
  const device = {
    address: driverData.udid,
    deviceId: driverData.udid,
    driverData,
  } as unknown as VirtualDriverDevice;
  const entry = (
    pid: number,
    ppid: number,
    folder: string,
    name = "launchd_sim",
  ): ProcessEntry => ({
    command: `${join("/Runtimes", name)} ${folder}/data/var/run/launchd_bootstrap.plist`,
    cpuSeconds: 1,
    pid,
    ppid,
  });

  const runner = () => new ScriptedProcessRunner([]);
  const sets = [
    [
      "the simlock set",
      async () => await createSlimDriver(runner(), new MemoryFilesystem(), undefined),
    ],
    [
      "the default set",
      async () =>
        await startSandboxed(runner(), { config: {}, driverConfig: { deviceSet: "default" } }),
    ],
  ] as const;

  it.each(sets)(
    "answers the one launchd_sim of the simulator's folder, in %s",
    async (_name, start) => {
      const driver = await start();
      const folder = join(driver.deviceRoot, driverData.udid);
      const other = join(driver.deviceRoot, "00000000-0000-0000-0000-000000000002");
      const shell = { command: "/bin/zsh", cpuSeconds: 1, pid: 5, ppid: 1 };

      expect(driver.cpuRoot(device, [shell, entry(10, 1, folder)])).toBe(10);
      expect(driver.cpuRoot(device, [entry(10, 1, folder), entry(11, 10, folder)])).toBe(10);
      expect(driver.cpuRoot(device, [entry(10, 1, folder), entry(20, 1, folder)])).toBeUndefined();
      expect(driver.cpuRoot(device, [entry(10, 1, other)])).toBeUndefined();
      expect(driver.cpuRoot(device, [shell])).toBeUndefined();
    },
  );
});
