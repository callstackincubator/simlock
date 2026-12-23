import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { FakeClock } from "../../../../ports/clock/index.js";
import { MemoryFilesystem } from "../../../../ports/filesystem/index.js";
import {
  ScriptedProcessRunner,
  type ScriptedProcessExpectation,
} from "../../../../ports/process/testing.js";
import { FakeProcessTable } from "../../../../ports/supervision/index.js";
import {
  bootScript,
  catalogListed,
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
} from "../../test-jail.js";
import { createDriver } from "../../test-index.js";
import { advanceUntil } from "../../../../test-support/advance-until.js";
import { driverData, simctl } from "../../test-slim.js";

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

// why: a boot gives the simulator a new root `launchd_sim` and a child under it.
function restart(table: FakeProcessTable, pid: number): void {
  table.set([
    {
      command: `${launchdProgram} ${join(deviceFolder, "data/var/run/launchd_bootstrap.plist")}`,
      cpuSeconds: 0,
      pid,
      ppid: 1,
    },
    { command: "/System/backboardd", cpuSeconds: 0, pid: pid + 1, ppid: pid },
  ]);
}

// why: the sandbox is macOS-only (ADR 0103): Windows never runs a sandboxed driver, and these fixtures name POSIX paths a Windows host reads differently.
describe.skipIf(process.platform === "win32")(
  "a sandboxed worker's lease-folder grant (ADR 0103 section 7)",
  () => {
    async function booted(
      afterwards: (filesystem: MemoryFilesystem) => ScriptedProcessExpectation[],
      clock = new FakeClock(),
    ) {
      const filesystem = new MemoryFilesystem();
      await plantBootFiles(filesystem);
      const table = new FakeProcessTable();
      plantProcesses(table);
      const runner = new ScriptedProcessRunner([...bootScript(), ...afterwards(filesystem)]);
      const driver = await startSandboxed(runner, { clock, processTable: table }, filesystem);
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

    it("grants the folder before addmedia too, and for no other verb, and not without the sandbox", async () => {
      const context = { hasTerminal: false, leaseFolder, platform: "ios" } as const;
      const { driver, filesystem } = await booted((fs) => [issueFileCall(fs, "MEDIA")]);

      for (const args of [
        ["launch", "com.x"],
        ["spawn", "/bin/ls"],
        ["list", "-j", "devices"],
        ["push", "com.x", "-"],
      ]) {
        await driver.passthrough("simctl", device, args, context);
      }
      expect(await filesystem.readFile(join(jailFolder, "grants")), "other verbs").toBe("");

      await driver.passthrough("simctl", device, ["addmedia", "photo.jpg"], context);
      expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(
        `1 grant ${readClass} MEDIA\n`,
      );

      const plain = await createDriver(new ScriptedProcessRunner([]));
      await expect(
        plain.passthrough("simctl", device, ["install", "App.ipa"], context),
      ).resolves.toMatchObject({
        command: "xcrun",
      });
    });

    it("refuses an install whose grant the simulator does not acknowledge within 2 s, and does not count it as granted", async () => {
      const clock = new FakeClock();
      const unanswered: ScriptedProcessExpectation = {
        match: {
          command: join(jailDirectory, "simlock-jail"),
          args: ["issue", "file", readClass, leaseFolder],
        },
        result: done("LATE\n"),
      };
      const { driver, filesystem } = await booted(
        (fs) => [unanswered, issueFileCall(fs, "AGAIN")],
        clock,
      );

      const refused = install(driver).then(
        () => undefined,
        (error: unknown) => error,
      );
      await advanceUntil(clock, refused, { withinMs: 4_000, stepMs: 100 });

      expect(await refused).toMatchObject({
        message:
          "Refusing `simctl install`: the sandbox did not open the lease's folder within 2 s",
        tool: "simctl",
      });
      await expect(install(driver)).resolves.toMatchObject({ command: "xcrun" });
      expect(await filesystem.readFile(join(jailFolder, "grants"))).toBe(
        `1 grant ${readClass} LATE\n2 grant ${readClass} AGAIN\n`,
      );
    });

    it("passes a filesystem failure of the grants file through as it is, not as PASSTHROUGH_REFUSED", async () => {
      const { driver, filesystem } = await booted((fs) => [issueFileCall(fs, "READ")]);
      filesystem.defineFailure(join(jailFolder, "grants"), "EIO");

      const error = await install(driver).then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toMatchObject({ code: "EIO" });
      expect(error).not.toHaveProperty("tool");
    });

    it("grants once per boot of the simulator: a second install asks for nothing, and an install after a recovery boot or a boot simlock did not make grants again", async () => {
      const { driver, filesystem, table } = await booted((fs) => [
        issueFileCall(fs, "FIRST"),
        ...bootScript({ renames: false, lsof: "none" }).slice(platformCalls().length),
        lsofCalls(510),
        checkCall(0, "", 510, 511),
        issueFileCall(fs, "AFTER"),
        {
          match: simctl("list", "-j", "devices"),
          result: done(
            JSON.stringify({
              devices: { [driverData.runtimeId]: [{ name: "one", state: "Booted", udid }] },
            }),
          ),
        },
        catalogListed(),
        lsofCalls(520),
        checkCall(0, "", 520, 521),
        issueFileCall(fs, "FOREIGN"),
      ]);
      const grants = () => filesystem.readFile(join(jailFolder, "grants"));

      await install(driver);
      await install(driver);
      expect(await grants()).toBe(`1 grant ${readClass} FIRST\n`);

      restart(table, 510);
      await driver.makeReady(device, { mode: "full", purpose: "recover" });
      await install(driver);
      expect(await grants()).toBe(`1 grant ${readClass} AFTER\n`);

      restart(table, 520);
      await driver.listManaged();
      await install(driver);
      expect(await grants()).toBe(`1 grant ${readClass} AFTER\n2 grant ${readClass} FOREIGN\n`);
    });
  },
);
