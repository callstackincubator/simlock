import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ScriptedProcessRunner } from "../../../../ports/process/testing.js";
import { FakeProcessSupervisor, FakeProcessTable } from "../../../../ports/supervision/index.js";
import {
  deviceFolder,
  done,
  jailFolder,
  launchdProgram,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  udid,
} from "../../test-jail.js";
import { RecordingLogger } from "../../test-index.js";
import { driverData, FaultyFilesystem, simctl } from "../../test-slim.js";

describe("a sandboxed worker's destroy (ADR 0103 section 2)", () => {
  it.each([
    { name: "removes the simulator's jail folder", failing: undefined },
    {
      name: "logs a jail folder that cannot be removed and still resolves",
      failing: "rm" as const,
    },
  ])(
    "lists the processes whose program lies in the device folder, whatever their command line says, before the delete, kills those still running after it, and $name",
    async ({ failing }) => {
      const filesystem = new FaultyFilesystem();
      await plantBootFiles(filesystem);
      await filesystem.mkdirp(jailFolder);
      for (const file of ["profile.sb", "profile", "token", "grants", "ack"]) {
        await filesystem.writeFileAtomic(join(jailFolder, file), "x");
      }
      const table = new FakeProcessTable();
      plantProcesses(table);
      const copyProgram = join(deviceFolder, "data/copy/launchd_sim");
      const command = (program: string) =>
        `${program} ${join(deviceFolder, "data/var/run/x.plist")}`;
      table.set([
        ...(await table.list()),
        { command: command(copyProgram), cpuSeconds: 0, pid: 800, ppid: 1 },
        { command: command("/bin/other"), cpuSeconds: 0, pid: 801, ppid: 1 },
        { command: command(copyProgram), cpuSeconds: 0, pid: 802, ppid: 1 },
        { command: "sh", cpuSeconds: 0, pid: 803, ppid: 1 },
      ]);
      const supervisor = new FakeProcessSupervisor([500, 800, 801, 803]);
      const order: string[] = [];
      const runner = new ScriptedProcessRunner([
        ...platformCalls(),
        {
          match: {
            command: "lsof",
            args: ["-a", "-d", "txt", "-Fpn", "-p", "500,501,900,800,801,802,803"],
          },
          onSpawn: () => void order.push("list"),
          result: done(
            [
              `p500\nftxt\nn${launchdProgram}\n`,
              `p800\nftxt\nn${copyProgram}\n`,
              "p801\nftxt\nn/bin/other\n",
              `p802\nftxt\nn${copyProgram}\n`,
              `p803\nftxt\nn${copyProgram}\n`,
            ].join(""),
            // why: real lsof exits 1 when some pid it was asked about is gone, as one of the table's always is.
            1,
          ),
        },
        { match: simctl("shutdown", udid) },
        { match: simctl("delete", udid), onSpawn: () => void order.push("delete") },
      ]);
      const logger = new RecordingLogger();
      const driver = await startSandboxed(
        runner,
        { logger, processSupervisor: supervisor, processTable: table },
        filesystem,
      );
      filesystem.failing = failing;

      await expect(
        driver.destroy({ address: udid, deviceId: udid, driverData }),
      ).resolves.toBeUndefined();

      expect(order).toEqual(["list", "delete"]);
      expect(supervisor.signals).toEqual([
        { pid: 800, signal: "SIGKILL" },
        { pid: 803, signal: "SIGKILL" },
      ]);
      expect(await filesystem.exists(jailFolder)).toBe(failing !== undefined);
      expect(
        logger.warnings.filter((message) => message.startsWith("could not remove the jail folder")),
      ).toEqual(
        failing === undefined ? [] : [`could not remove the jail folder of ${udid}: disk full`],
      );
    },
  );

  it("deletes nothing while the process table cannot be read, since a copy it cannot list would outlive the simulator, and deletes on a read that is only slow", async () => {
    const filesystem = new FaultyFilesystem();
    await plantBootFiles(filesystem);
    const table = new FakeProcessTable();
    const runner = new ScriptedProcessRunner([
      ...platformCalls(),
      { match: simctl("shutdown", udid) },
      { match: simctl("delete", udid) },
    ]);
    const driver = await startSandboxed(runner, { processTable: table }, filesystem);
    const device = { address: udid, deviceId: udid, driverData };
    const started = runner.calls.length;

    table.failNext(new Error("could not read the process table: timeout"));
    await expect(driver.destroy(device)).rejects.toThrow("could not read the process table");
    expect(runner.calls.slice(started)).toEqual([]);

    table.set([]);
    table.slow = true;
    await expect(driver.destroy(device)).resolves.toBeUndefined();
    expect(runner.calls.slice(started).map((call) => call.args)).toEqual([
      simctl("shutdown", udid).args,
      simctl("delete", udid).args,
    ]);
  });
});
