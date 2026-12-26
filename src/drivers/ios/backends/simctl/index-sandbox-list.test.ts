import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { FakeProcessTable } from "../../../../ports/supervision/index.js";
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
} from "../../test-jail.js";
import { deviceRoot, driverData, simctl } from "../../test-slim.js";

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's listManaged (ADR 0103 section 3)",
  () => {
    it("marks each running simulator sandboxed or not by its check, and leaves a stopped one, one with no root process, and one whose check exits with another code, unmarked", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const [second, third, stopped, broken] = ["2", "3", "4", "5"].map(
        (tail) => udid.slice(0, -1) + tail,
      ) as [string, string, string, string];
      for (const other of [second, third, stopped, broken]) {
        await filesystem.mkdirp(join(deviceRoot, other, "data"));
      }
      const table = new FakeProcessTable();
      plantProcesses(table);
      const bootstrap = (folder: string) =>
        `${launchdProgram} ${join(folder, "data/var/run/launchd_bootstrap.plist")}`;
      table.set([
        ...(await table.list()),
        { command: bootstrap(join(deviceRoot, second)), cpuSeconds: 0, pid: 600, ppid: 1 },
        { command: "/System/backboardd", cpuSeconds: 0, pid: 601, ppid: 600 },
        { command: bootstrap(join(deviceRoot, third)), cpuSeconds: 0, pid: 700, ppid: 1 },
        { command: bootstrap(join(deviceRoot, broken)), cpuSeconds: 0, pid: 800, ppid: 1 },
        { command: bootstrap(join(deviceRoot, stopped)), cpuSeconds: 0, pid: 950, ppid: 1 },
      ]);
      const entry = (name: string, id: string, state: string) => ({ name, state, udid: id });
      const listing = JSON.stringify({
        devices: {
          [driverData.runtimeId]: [
            entry("one", udid, "Booted"),
            entry("two", second, "Booted"),
            entry("five", broken, "Booted"),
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
        lsofCalls(800),
        checkCall(2, "simlock-jail: usage\n", 800),
        lsofCalls(950),
        checkCall(0, "", 950),
      ]);
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      const reality = await driver.listManaged();

      expect(runner.calls.some((call) => call.args.some((arg) => arg.includes("950")))).toBe(false);
      expect(reality.devices.map((device) => [device.deviceId, device.sandboxed])).toEqual([
        [udid, true],
        [second, false],
        [broken, undefined],
        [third, undefined],
        [stopped, undefined],
      ]);
    });

    // why: the startup listing has 60 s for every simulator together, so one patient read would lose the whole platform on a starved Mac (#2925). A read the kernel holds ends only with the hold, whatever its limit.
    it("gives a starved process-table read only the quick try: a running simulator is then listed with no word on its sandbox", async () => {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      table.slow = true;
      const listing = JSON.stringify({
        devices: { [driverData.runtimeId]: [{ name: "one", state: "Booted", udid }] },
      });
      const runner = new ScriptedProcessRunner([
        ...platformCalls(),
        { match: simctl("list", "-j", "devices"), result: done(listing) },
        catalogListed(),
        lsofCalls(500),
        checkCall(),
      ]);
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);

      const reality = await driver.listManaged();

      expect(
        reality.devices.map(({ deviceId, runState, sandboxed }) => [deviceId, runState, sandboxed]),
      ).toEqual([[udid, "running", undefined]]);
    });
  },
);
