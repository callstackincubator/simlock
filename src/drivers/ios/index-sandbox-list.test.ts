import { describe, expect, it } from "vitest";

import { FakeProcessTable, MemoryFilesystem, ScriptedProcessRunner } from "../../ports/index.js";
import {
  catalogListed,
  checkCall,
  done,
  launchdProgram,
  lsofCalls,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  udid,
} from "./test-jail.js";
import { deviceRoot, driverData, simctl } from "./test-slim.js";

describe("a sandboxed worker's listManaged (ADR 0103 section 3)", () => {
  it("marks each running simulator sandboxed or not by its check, and leaves a stopped one, and one whose check cannot run, unmarked", async () => {
    const filesystem = new MemoryFilesystem();
    await plantBootFiles(filesystem);
    const [second, third, stopped] = ["2", "3", "4"].map((tail) => udid.slice(0, -1) + tail) as [
      string,
      string,
      string,
    ];
    for (const other of [second, third, stopped]) {
      await filesystem.mkdirp(`${deviceRoot}/${other}/data`);
    }
    const table = new FakeProcessTable();
    plantProcesses(table);
    const bootstrap = (folder: string) =>
      `${launchdProgram} ${folder}/data/var/run/launchd_bootstrap.plist`;
    table.set([
      ...(await table.list()),
      { command: bootstrap(`${deviceRoot}/${second}`), cpuSeconds: 0, pid: 600, ppid: 1 },
      { command: "/System/backboardd", cpuSeconds: 0, pid: 601, ppid: 600 },
      { command: bootstrap(`${deviceRoot}/${third}`), cpuSeconds: 0, pid: 700, ppid: 1 },
    ]);
    const entry = (name: string, id: string, state: string) => ({ name, state, udid: id });
    const listing = JSON.stringify({
      devices: {
        [driverData.runtimeId]: [
          entry("one", udid, "Booted"),
          entry("two", second, "Booted"),
          entry("three", third, "Booted"),
          entry("four", stopped, "Shutdown"),
        ],
      },
    });
    const runner = new ScriptedProcessRunner([
      ...platformCalls(),
      { match: simctl("list", "-j", "devices"), result: done(listing) },
      catalogListed(),
      lsofCalls(500),
      checkCall(),
      lsofCalls(600),
      checkCall(1, "simlock-jail: not sandboxed: 601\n", 600, 601),
    ]);
    const driver = await startSandboxed(runner, { processTable: table }, filesystem);

    const reality = await driver.listManaged();

    expect(reality.devices.map((device) => [device.deviceId, device.sandboxed])).toEqual([
      [udid, true],
      [second, false],
      [third, undefined],
      [stopped, undefined],
    ]);
  });
});
