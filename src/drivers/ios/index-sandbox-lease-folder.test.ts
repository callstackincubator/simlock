import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { MemoryFilesystem } from "../../ports/filesystem/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../ports/process/index.js";
import { FakeProcessTable } from "../../ports/supervision/index.js";
import {
  bootScript,
  checkCall,
  deviceFolder,
  done,
  jailDirectory,
  jailFolder,
  launchdProgram,
  lsofCalls,
  plantBootFiles,
  platformCalls,
  plantProcesses,
  startSandboxed,
  udid,
} from "./test-jail.js";
import { driverData } from "./test-slim.js";

const device = { address: udid, deviceId: udid, driverData, physical: false } as const;
const leaseFolder = "/data/lease-files/lease-1";
const readClass = `com.simlock.read.${udid}`;

// why: the jail's `issue file` as the daemon runs it, and the library in the simulator answering at once by writing the acknowledgement the driver reads.
function issueFileCall(filesystem: MemoryFilesystem, token: string): ScriptedProcessExpectation {
  return {
    match: {
      command: join(jailDirectory, "simlock-jail"),
      args: ["issue", "file", readClass, leaseFolder],
    },
    onSpawn: async () => {
      await filesystem.writeFileAtomic(join(jailFolder, "ack"), "99\n");
    },
    result: done(`${token}\n`),
  };
}

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's lease-folder grant (ADR 0103 section 7)",
  () => {
    async function booted(
      afterwards: (filesystem: MemoryFilesystem) => ScriptedProcessExpectation[],
    ) {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner([...bootScript(), ...afterwards(filesystem)]);
      const driver = await startSandboxed(runner, { processTable: table }, filesystem);
      await driver.makeReady(device, { mode: "full", purpose: "prepare" });
      return { driver, filesystem, runner, table };
    }

    const install = (driver: Awaited<ReturnType<typeof booted>>["driver"]) =>
      driver.passthrough("simctl", device, ["install", "App.ipa"], {
        hasTerminal: false,
        leaseFolder,
        platform: "ios",
      });

    it("gives the simulator read access to the lease's folder before an install", async () => {
      const { driver, filesystem } = await booted((fs) => [issueFileCall(fs, "READ")]);

      await expect(install(driver)).resolves.toMatchObject({ command: "xcrun" });

      expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(
        `1 grant ${readClass} READ\n`,
      );
    });

    it("grants once per boot of the simulator: a second install asks for nothing, and an install after a recovery boot grants again", async () => {
      const { driver, filesystem, table } = await booted((fs) => [
        issueFileCall(fs, "FIRST"),
        ...bootScript({ renames: false, lsof: "none" }).slice(platformCalls().length),
        lsofCalls(510),
        checkCall(0, "", 510, 511),
        issueFileCall(fs, "AFTER"),
      ]);
      const grants = () => filesystem.readFile(join(jailFolder, "grants"));

      await install(driver);
      await install(driver);
      expect(await grants()).toBe(`1 grant ${readClass} FIRST\n`);

      table.set([
        {
          command: `${launchdProgram} ${join(deviceFolder, "data/var/run/launchd_bootstrap.plist")}`,
          cpuSeconds: 0,
          pid: 510,
          ppid: 1,
        },
        { command: "/System/backboardd", cpuSeconds: 0, pid: 511, ppid: 510 },
      ]);
      await driver.makeReady(device, { mode: "full", purpose: "recover" });
      await install(driver);
      expect(await grants()).toBe(`1 grant ${readClass} AFTER\n`);
    });
  },
);
