import { describe, expect, it } from "vitest";

import {
  FakeProcessSupervisor,
  FakeProcessTable,
  MemoryFilesystem,
  ScriptedProcessRunner,
} from "../../ports/index.js";
import {
  deviceFolder,
  done,
  launchdProgram,
  plantBootFiles,
  plantProcesses,
  platformCalls,
  startSandboxed,
  udid,
} from "./test-jail.js";
import { driverData, simctl } from "./test-slim.js";

describe("a sandboxed worker's destroy (ADR 0103 section 2)", () => {
  it("lists the processes whose program lies in the device folder before the delete, and kills those still running after it", async () => {
    const filesystem = new MemoryFilesystem();
    await plantBootFiles(filesystem);
    const table = new FakeProcessTable();
    plantProcesses(table);
    const copyProgram = `${deviceFolder}/data/copy/launchd_sim`;
    const command = (program: string) => `${program} ${deviceFolder}/data/var/run/x.plist`;
    table.set([
      ...(await table.list()),
      { command: command(copyProgram), cpuSeconds: 0, pid: 800, ppid: 1 },
      { command: command("/bin/other"), cpuSeconds: 0, pid: 801, ppid: 1 },
      { command: command(copyProgram), cpuSeconds: 0, pid: 802, ppid: 1 },
    ]);
    const supervisor = new FakeProcessSupervisor([500, 800, 801]);
    const order: string[] = [];
    const runner = new ScriptedProcessRunner([
      ...platformCalls(),
      {
        match: { command: "lsof", args: ["-a", "-d", "txt", "-Fpn", "-p", "500,800,801,802"] },
        onSpawn: () => void order.push("list"),
        result: done(
          [
            `p500\nftxt\nn${launchdProgram}\n`,
            `p800\nftxt\nn${copyProgram}\n`,
            "p801\nftxt\nn/bin/other\n",
            `p802\nftxt\nn${copyProgram}\n`,
          ].join(""),
        ),
      },
      { match: simctl("shutdown", udid) },
      { match: simctl("delete", udid), onSpawn: () => void order.push("delete") },
    ]);
    const driver = await startSandboxed(
      runner,
      { processSupervisor: supervisor, processTable: table },
      filesystem,
    );

    await driver.destroy({ address: udid, deviceId: udid, driverData });

    expect(order).toEqual(["list", "delete"]);
    expect(supervisor.signals).toEqual([{ pid: 800, signal: "SIGKILL" }]);
  });
});
